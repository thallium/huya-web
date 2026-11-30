import { AppError, channelFrom, resolveChatRoom } from './huya.js';
import { command, groupRegistration, decodeChatFrame } from './chat-protocol.js';

const ENDPOINT = 'wss://cdnws.api.huya.com/';
export class ChatHub {
  constructor({resolveRoom = resolveChatRoom, socketFactory = url => new WebSocket(url), maxRooms = 8, maxClients = 24, retryMs = 1000} = {}) {
    this.resolveRoom = resolveRoom;
    this.socketFactory = socketFactory;
    this.maxRooms = maxRooms;
    this.maxClients = maxClients;
    this.retryMs = retryMs;
    this.rooms = new Map();
    this.clients = 0;
    this.closed = false;
  }
  subscribe(value, listener) {
    if (this.closed) throw new AppError('Chat is shutting down.', 503);
    const channel = channelFrom(value);
    if (this.clients >= this.maxClients || (!this.rooms.has(channel) && this.rooms.size >= this.maxRooms)) throw new AppError('Chat connection limit reached. Try again later.', 429);
    let room = this.rooms.get(channel);
    const fresh = !room;
    if (fresh) {
      room = {channel, listeners: new Set(), attempts: 0, sequence: 0, status: {state: 'connecting', message: 'Connecting…'}, stopped: false};
      this.rooms.set(channel, room);
    }
    room.listeners.add(listener);
    this.clients++;
    listener('status', room.status);
    if (fresh) void this.connect(room);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      room.listeners.delete(listener);
      this.clients--;
      if (!room.listeners.size) this.stop(room);
    };
  }
  broadcast(room, event, data) {
    for (const listener of room.listeners) {
      try { listener(event, data); } catch { /* A disconnected viewer cannot break other viewers. */ }
    }
  }
  status(room, state, message) {
    room.status = {state, message};
    this.broadcast(room, 'status', room.status);
  }
  clearConnection(room) {
    clearTimeout(room.deadline);
    clearInterval(room.heartbeat);
    room.controller?.abort();
    const socket = room.socket;
    room.socket = null;
    if (socket) {
      try { socket.close(); } catch { /* Already closed. */ }
    }
  }
  retry(room, socket, offline = false) {
    if (room.stopped || (socket && room.socket !== socket) || room.retryTimer) return;
    this.clearConnection(room);
    this.status(room, offline ? 'offline' : 'reconnecting', offline ? 'Room offline' : 'Reconnecting…');
    const delay = offline ? 30000 : Math.min(30000, this.retryMs * 2 ** Math.min(room.attempts++, 5));
    room.retryTimer = setTimeout(() => {
      room.retryTimer = null;
      void this.connect(room);
    }, delay).unref();
  }
  async connect(room) {
    if (room.stopped) return;
    room.controller = new AbortController();
    this.status(room, 'connecting', 'Connecting…');
    try {
      const info = await this.resolveRoom(room.channel, {signal: room.controller.signal});
      if (room.stopped) return;
      if (info.status === 'offline') { this.retry(room, null, true); return; }
      const socket = this.socketFactory(ENDPOINT);
      room.socket = socket;
      socket.binaryType = 'arraybuffer';
      room.lastActivity = Date.now();
      room.deadline = setTimeout(() => this.retry(room, socket), 12000).unref();
      socket.addEventListener('open', () => {
        if (room.socket !== socket || room.stopped) return;
        try {
          // These commands only subscribe to public room events and maintain the connection.
          socket.send(groupRegistration(info.uid));
          socket.send(command(5));
          room.heartbeat = setInterval(() => {
            if (Date.now() - room.lastActivity > 90000) { this.retry(room, socket); return; }
            try { socket.send(command(5)); } catch { this.retry(room, socket); }
          }, 30000).unref();
        } catch { this.retry(room, socket); }
      });
      socket.addEventListener('message', event => {
        if (room.socket !== socket || room.stopped) return;
        room.lastActivity = Date.now();
        if (!(event.data instanceof ArrayBuffer) && !ArrayBuffer.isView(event.data)) return;
        if (event.data.byteLength > 2 * 1024 * 1024) { this.retry(room, socket); return; }
        let decoded;
        try { decoded = decodeChatFrame(event.data); } catch { return; }
        if (decoded.type === 17 && Number(decoded.code) !== 0) { this.retry(room, socket); return; }
        if (decoded.type === 17 || decoded.messages.length) {
          clearTimeout(room.deadline);
          room.attempts = 0;
          if (room.status.state !== 'live') this.status(room, 'live', 'Connected');
        }
        const now = Date.now();
        if (!room.rateWindow || now - room.rateWindow >= 1000) { room.rateWindow = now; room.rateCount = 0; }
        for (const item of decoded.messages) {
          if (++room.rateCount > 30) break;
          this.broadcast(room, 'message', {...item, id: `${now}-${++room.sequence}`, time: now});
        }
      });
      socket.addEventListener('error', () => this.retry(room, socket));
      socket.addEventListener('close', () => this.retry(room, socket));
    } catch {
      if (!room.stopped) this.retry(room);
    }
  }
  stop(room) {
    if (room.stopped) return;
    room.stopped = true;
    clearTimeout(room.retryTimer);
    this.clearConnection(room);
    this.rooms.delete(room.channel);
  }
  close() {
    this.closed = true;
    for (const room of this.rooms.values()) this.stop(room);
  }
}
