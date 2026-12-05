const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const yauzl = require('yauzl');
const { workDir, getBinary, spawnCli, killProc, dumpLogs, sleep } = require('../lib/framework.cjs');

// A local stand-in for the dashboard that turns transfers and direct links on in welcome, and a node-datachannel peer
// that plays the browser tab through it, with no STUN. The tab uploads a 10 MB folder as 1 zip from client-zip, then
// downloads it back. The built binary must load node-datachannel, advertise direct_link and file_transfer, answer
// the offer, open the link, and give back every file with the same SHA-256.
const TOKEN = 'pga_e2e_device_agent_file_transfer_00';
const DEADLINE_MS = 60000;
const WINDOW_BYTES = 4 * 1024 * 1024;
const PIECE_BYTES = 16 * 1024;
const ACK_EVERY_BYTES = 1024 * 1024;
const DIRECT_LINK_ID = 'dl-00000000-0000-4000-8000-00000000e2e8';

const FOLDER = path.join(workDir, 'device-agent-file-transfer');
const SOURCE = path.join(FOLDER, 'source', 'photos');
const DESTINATION = path.join(FOLDER, 'dest');
const UPLOADED = path.join(DESTINATION, 'photos');
const SOURCE_FILES = {
  'a.bin': 6 * 1024 * 1024,
  'sub/b.bin': 4 * 1024 * 1024,
  'note.txt': 11,
};
const EMPTY_FOLDER = 'empty';

let nextRequestId = 0;

function frame(kind, ch, op, payload, id = '') {
  return JSON.stringify({ v: 1, kind, ch, op, id, seq: 0, ts: Math.floor(Date.now() / 1000), payload });
}

function welcomePayload() {
  return {
    device_agent_id: '00000000-0000-4000-8000-00000000e2e8',
    accepted_proto: 1,
    heartbeat_interval_seconds: 30,
    stats_interval_seconds: 60,
    server_time: Math.floor(Date.now() / 1000),
    max_frame_bytes: 32768,
    terminal_enabled: false,
    file_manager_enabled: true,
    file_max_concurrent_operations: 1,
    direct_link_enabled: true,
    direct_max_links: 8,
    file_transfer_enabled: true,
    file_transfer_window_bytes: WINDOW_BYTES,
    file_max_concurrent_transfers: 3,
  };
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function plantSource() {
  fs.rmSync(FOLDER, { recursive: true, force: true });
  fs.mkdirSync(path.join(SOURCE, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(SOURCE, EMPTY_FOLDER));
  fs.mkdirSync(DESTINATION, { recursive: true });
  for (const [name, size] of Object.entries(SOURCE_FILES)) {
    fs.writeFileSync(path.join(SOURCE, name), name === 'note.txt' ? 'hello world' : crypto.randomBytes(size));
  }
}

function sourceHashes() {
  const hashes = {};
  for (const name of Object.keys(SOURCE_FILES)) {
    hashes[name] = sha256(fs.readFileSync(path.join(SOURCE, name)));
  }
  return hashes;
}

/** The zip the tab writes, from client-zip, with a folder entry before each file inside it. */
async function uploadZip() {
  const { makeZip } = await import('client-zip');
  const entries = [{ name: 'sub/' }, { name: `${EMPTY_FOLDER}/` }];
  let bytes = 0;
  for (const name of Object.keys(SOURCE_FILES)) {
    const input = fs.readFileSync(path.join(SOURCE, name));
    bytes += input.length;
    entries.push({ name, input, lastModified: new Date() });
  }
  const zip = Buffer.from(await new Response(makeZip(entries)).arrayBuffer());
  return { zip, bytes };
}

/** The stand-in dashboard: answers hello, and lets the test send requests and see the agent's frames. */
function startTransferDashboard() {
  return new Promise((resolve, reject) => {
    const state = { socket: null, capabilities: null, pending: new Map(), onCandidate: null };
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });

    server.on('connection', (socket) => {
      socket.on('message', (data) => {
        let inbound;
        try { inbound = JSON.parse(data.toString()); } catch { return; }
        const { kind, ch, op, payload, id } = inbound;

        if (ch === 'system' && op === 'hello') {
          state.capabilities = payload.capabilities;
          socket.send(frame('res', 'system', 'welcome', welcomePayload(), id));
          state.socket = socket;
        } else if (kind === 'res' && state.pending.has(id)) {
          state.pending.get(id)(payload);
          state.pending.delete(id);
        } else if (ch === 'direct' && op === 'candidate' && kind === 'event') {
          state.onCandidate?.(payload);
        }
      });
    });

    const ask = (ch, op, payload) => new Promise((answer) => {
      const id = `e2e-transfer-${nextRequestId++}`;
      state.pending.set(id, answer);
      state.socket.send(frame('req', ch, op, payload, id));
    });

    server.once('listening', () => resolve({ server, port: server.address().port, state, ask }));
    server.once('error', reject);
  });
}

/** The tab's 1 connection to the device: offer through the stand-in, candidates both ways, held until the answer. */
async function connectTab(ndc, dashboard, firstLabel) {
  const peer = new ndc.PeerConnection('e2e-tab', { iceServers: [] });
  const heldFromAgent = [];
  let answerSet = false;
  dashboard.state.onCandidate = (candidate) => {
    if (!candidate.candidate) return;
    if (answerSet) peer.addRemoteCandidate(candidate.candidate, candidate.sdp_mid);
    else heldFromAgent.push(candidate);
  };
  const offerSdp = new Promise((resolve) => peer.onLocalDescription((sdp, type) => {
    if (type === 'offer') resolve(sdp);
  }));
  const fromTab = [];
  let offerSent = false;
  const sendCandidate = (candidate) => dashboard.state.socket.send(frame('event', 'direct', 'candidate', candidate));
  peer.onLocalCandidate((candidate, mid) => {
    const event = { direct_link_id: DIRECT_LINK_ID, candidate: candidate.replace(/^a=/, ''), sdp_mid: mid };
    if (offerSent) sendCandidate(event);
    else fromTab.push(event);
  });

  const channel = peer.createDataChannel(firstLabel);
  const opened = new Promise((resolve) => channel.onOpen(resolve));
  const answer = await dashboard.ask('direct', 'offer', {
    direct_link_id: DIRECT_LINK_ID, sdp: await offerSdp, ice_servers: [],
  });
  offerSent = true;
  fromTab.splice(0).forEach(sendCandidate);
  if (!answer || typeof answer.sdp !== 'string') throw new Error(`direct/offer answered ${JSON.stringify(answer)}`);
  peer.setRemoteDescription(answer.sdp, 'answer');
  answerSet = true;
  heldFromAgent.splice(0).forEach((candidate) => peer.addRemoteCandidate(candidate.candidate, candidate.sdp_mid));
  await opened;
  return { peer, channel };
}

/** The tab's upload: 16 KB pieces, at most the window past the last ack, then waits for done. */
function sendUpload(channel, zip) {
  return new Promise((resolve, reject) => {
    let sent = 0;
    let acked = 0;
    const pump = () => {
      while (sent < zip.length && sent - acked + PIECE_BYTES <= WINDOW_BYTES) {
        const piece = zip.subarray(sent, Math.min(zip.length, sent + PIECE_BYTES));
        channel.sendMessageBinary(piece);
        sent += piece.length;
      }
    };
    channel.onMessage((message) => {
      const parsed = JSON.parse(String(message));
      if (typeof parsed.ack_bytes === 'number') {
        acked = parsed.ack_bytes;
        pump();
      } else if (parsed.error) {
        reject(new Error(`the upload failed: ${JSON.stringify(parsed.error)}`));
      } else if (parsed.done) {
        resolve(parsed.done);
      }
    });
    pump();
  });
}

/** The tab's download: stores each piece, acks every 1 MB, closes the channel on done. */
function receiveDownload(channel) {
  return new Promise((resolve, reject) => {
    const pieces = [];
    let received = 0;
    let acked = 0;
    let total = null;
    channel.onMessage((message) => {
      if (typeof message !== 'string') {
        const piece = Buffer.from(message);
        pieces.push(piece);
        received += piece.length;
        if (received - acked >= ACK_EVERY_BYTES) {
          acked = received;
          channel.sendMessage(JSON.stringify({ ack_bytes: received }));
        }
        return;
      }
      const parsed = JSON.parse(message);
      if (parsed.total) {
        total = parsed.total;
      } else if (parsed.error) {
        reject(new Error(`the download failed: ${JSON.stringify(parsed.error)}`));
      } else if (parsed.done) {
        channel.sendMessage(JSON.stringify({ ack_bytes: received }));
        resolve({ zip: Buffer.concat(pieces), total, done: parsed.done });
      }
    });
  });
}

/** Each file entry's SHA-256 by name, and the folder entries. */
function zipContents(zip) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true }, (openError, zipFile) => {
      if (openError) return reject(openError);
      const files = {};
      const folders = [];
      zipFile.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          folders.push(entry.fileName);
          zipFile.readEntry();
          return;
        }
        zipFile.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const hash = crypto.createHash('sha256');
          stream.on('data', (piece) => hash.update(piece));
          stream.on('end', () => {
            files[entry.fileName] = hash.digest('hex');
            zipFile.readEntry();
          });
        });
      });
      zipFile.on('end', () => resolve({ files, folders }));
      zipFile.on('error', reject);
      zipFile.readEntry();
    });
  });
}

async function waitFor(condition) {
  const deadline = Date.now() + DEADLINE_MS;
  while (Date.now() < deadline && !condition()) {
    await sleep(250);
  }
  return condition();
}

function withDeadline(promise, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over 60 s`)), DEADLINE_MS); }),
  ]).finally(() => clearTimeout(timer));
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

module.exports = {
  name: 'device-agent-file-transfer',
  async run() {
    const ndcModule = require('node-datachannel');
    const ndc = ndcModule.default ?? ndcModule;
    plantSource();
    const hashes = sourceHashes();
    const dashboard = await startTransferDashboard();
    const log = path.join(workDir, 'device-agent-file-transfer.log');
    const args = ['device', 'connect', '--foreground', '--token', TOKEN,
        '--manage', `ws://127.0.0.1:${dashboard.port}`];
    process.stdout.write(`  args: ${args.join(' ')}\n`);
    const proc = spawnCli(getBinary(), args, { logFile: log });
    let peer = null;

    try {
      if (!(await waitFor(() => dashboard.state.socket !== null))) throw new Error('the agent never sent hello');
      const { capabilities } = dashboard.state;
      check(capabilities.includes('direct_link') && capabilities.includes('file_transfer'),
        `the agent did not advertise direct_link and file_transfer: ${capabilities.join(', ')}`);
      process.stdout.write('  advertised direct_link and file_transfer\n');

      const { zip, bytes } = await uploadZip();
      const upload = await dashboard.ask('file', 'upload', {
        path: UPLOADED, kind: 'folder', bytes, zip_bytes: zip.length,
      });
      check(upload && /^ft-[0-9a-f]{32}$/.test(upload.transfer_id), `file/upload answered ${JSON.stringify(upload)}`);
      const tab = await withDeadline(connectTab(ndc, dashboard, upload.transfer_id), 'the direct link');
      peer = tab.peer;
      process.stdout.write('  the direct link opened\n');

      const uploadDone = await withDeadline(sendUpload(tab.channel, zip), 'the upload');
      check(JSON.stringify(uploadDone) === JSON.stringify({ path: UPLOADED, skipped_count: 0, skipped: [] }),
        `the upload's done was ${JSON.stringify(uploadDone)}`);
      for (const [name, hash] of Object.entries(hashes)) {
        check(sha256(fs.readFileSync(path.join(UPLOADED, name))) === hash, `the uploaded ${name} differs`);
      }
      check(fs.statSync(path.join(UPLOADED, EMPTY_FOLDER)).isDirectory(), 'the empty folder did not land');
      check(fs.readdirSync(DESTINATION).length === 1, `the hidden items stayed: ${fs.readdirSync(DESTINATION)}`);
      process.stdout.write(`  uploaded ${zip.length} bytes as 1 zip, every file the same\n`);

      const download = await dashboard.ask('file', 'download', { paths: [UPLOADED] });
      check(download && download.name === 'photos.zip' && /^ft-/.test(download.transfer_id),
        `file/download answered ${JSON.stringify(download)}`);
      const downloadChannel = peer.createDataChannel(download.transfer_id);
      const received = await withDeadline(receiveDownload(downloadChannel), 'the download');
      check(JSON.stringify(received.total) === JSON.stringify({ files: 3, bytes }),
        `the download's total was ${JSON.stringify(received.total)}`);
      check(received.done.bytes === received.zip.length && received.done.skipped === 0,
        `the download's done was ${JSON.stringify(received.done)}`);
      const contents = await zipContents(received.zip);
      for (const [name, hash] of Object.entries(hashes)) {
        check(contents.files[`photos/${name}`] === hash, `the downloaded photos/${name} differs`);
      }
      check(contents.folders.includes(`photos/${EMPTY_FOLDER}/`), 'the download left out the empty folder');
      process.stdout.write(`  downloaded it back as ${received.zip.length} bytes, every file the same\n`);
    } catch (err) {
      dumpLogs(log);
      throw err;
    } finally {
      peer?.close();
      ndc.cleanup();
      killProc(proc);
      dashboard.server.close();
      await sleep(500);
    }
  },
};
