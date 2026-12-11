import { DurableObject } from 'cloudflare:workers'

import {
  PROTOCOL_VERSION,
  emptyPublishState,
  emptyRadioState,
  hueFromId,
  type ClientMessage,
  type PeerInfo,
  type PeerPublishState,
  type RadioAction,
  type RadioState,
  type RadioTrack,
  type RTCIceServerConfig,
  type ServerMessage
} from '../../src/shared/protocol'
import { resolveIceServers, type IceEnv } from './ice'

/**
 * One room, one Durable Object.
 *
 * A Durable Object is a single-threaded actor with a stable identity, which is
 * exactly the shape of a signalling room: everyone in `salinha` is routed to
 * the same instance, so the peer list is just a field. No database, no
 * coordination, no cross-instance messaging.
 *
 * ## Hibernation, and why the ping design changed
 *
 * The free plan bills 100,000 requests a day, and a WebSocket MESSAGE counts
 * as a request. The original Node server pinged every 5 seconds to measure
 * round-trip time: 17,280 messages per peer per day. Three friends talking all
 * afternoon would have burned through the free tier on keepalives alone.
 *
 * Two changes fix that:
 *
 * 1. `setWebSocketAutoResponse` makes the runtime answer the keepalive at the
 *    edge — the Durable Object is never woken and the message is not billed.
 * 2. `ctx.acceptWebSocket` (rather than `ws.accept()`) lets the object be
 *    evicted from memory while sockets stay connected. Peers idling between
 *    streams cost nothing.
 *
 * The signalling RTT that the old ping measured was never displayed anywhere —
 * the latency in the UI comes from `getStats()` on the peer connection, which
 * is the number that actually matters.
 */

/** Survives hibernation by riding on the socket itself. */
interface Attachment {
  info: PeerInfo
  state: PeerPublishState
  /** Stable across this client's reconnects. See the protocol comment. */
  clientId: string
}

/**
 * How often an occupied room re-announces itself to the directory.
 *
 * The directory expires an entry it has not heard from, because a room
 * that dies without cleaning up is indistinguishable from a quiet one.
 * This has to beat comfortably inside that window.
 */
const HEARTBEAT_MS = 25_000

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Answered by the runtime without waking us. Must be a literal match.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))

    // The name has to be read back from storage before anything can run,
    // because hibernation destroys this object and rebuilds it. As a plain
    // field it came back empty, every room reported itself under "", they
    // all overwrote each other in the directory, and no room ever
    // disappeared — one would clear the key and the next heartbeat would
    // put it straight back.
    ctx.blockConcurrencyWhile(async () => {
      this.name = (await ctx.storage.get<string>('name')) ?? ''
    })
  }

  /**
   * Tell the directory what is in here now.
   *
   * Called after anything that changes the answer — someone arriving,
   * leaving, or starting a broadcast — and on a timer while occupied. Never
   * awaited by the protocol path: the census failing must not be able to
   * delay or break somebody joining a room.
   */
  private report(): void {
    // Without a name there is nothing the directory can key on, and an
    // entry under "" is one every other room will fight over.
    if (!this.name) return

    const inside = this.peers()
    let live = false
    let showing: string | undefined
    let since = Number.MAX_SAFE_INTEGER

    for (const { data } of inside) {
      if (data.state.screen) {
        live = true
        // First publisher wins. With two broadcasts the entrance is not the
        // place to disambiguate — walking in is.
        showing ??= data.state.screenLabel
      }
      if (data.info.joinedAt < since) since = data.info.joinedAt
    }

    const body = JSON.stringify({
      room: this.name,
      people: inside.map(({ data }) => ({ name: data.info.name, hue: data.info.hue })),
      live,
      showing,
      since: inside.length > 0 ? since : Date.now()
    })

    this.ctx.waitUntil(
      this.env.DIRECTORY.get(this.env.DIRECTORY.idFromName('global'))
        .fetch('https://directory/report', { method: 'POST', body })
        .then(() => undefined)
        .catch(() => undefined)
    )

    // Keep beating only while there is something to report. An empty room
    // that keeps waking itself up forever is a room nobody is in, costing
    // money.
    if (inside.length > 0) void this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS)
  }

  /** The heartbeat. Re-reports, or goes quiet if everyone has gone. */
  async alarm(): Promise<void> {
    this.report()
    // A radio tambem se concerta aqui.
    //
    // A reconciliacao so acontecia quando alguem agia ou entrava — e uma
    // sala ouvindo musica em silencio nao faz nenhuma das duas coisas. O
    // resultado foi uma faixa que terminou e ficou parada, com o tocador de
    // cada um repetindo o fim dela. Este batimento ja existe e ja roda
    // enquanto houver gente; passar a radio por ele fecha o unico caso em
    // que o servidor sabia o que fazer e nao era perguntado.
    const radio = await this.radio()
    if (!radio.on) return
    const limpo = this.sanear(radio)
    if (limpo.playing !== radio.playing || limpo.listeners.length !== radio.listeners.length) {
      await this.publishRadio(limpo)
    }
  }

  /**
   * This room's own name.
   *
   * A Durable Object addressed by name cannot read that name back, so the
   * Worker passes it on the upgrade. Kept in storage rather than memory
   * because this object does not survive hibernation and the directory
   * lists rooms by the name people type.
   */
  private name = ''

  async fetch(request: Request): Promise<Response> {
    const named = new URL(request.url).searchParams.get('name')
    if (named && named !== this.name) {
      this.name = named
      await this.ctx.storage.put('name', named)
    }

    // Diagnostics. Knowing the room name already lets anyone join it and see
    // the same list, so this exposes nothing new — it just makes the server's
    // own view readable without a client attached.
    if (new URL(request.url).searchParams.has('peers')) {
      return Response.json({
        peers: this.peers().map(({ data }) => ({
          name: data.info.name,
          id: data.info.id.slice(0, 8),
          joinedAt: new Date(data.info.joinedAt).toISOString(),
          publishing: data.state
        })),
        sockets: this.ctx.getWebSockets().length
      })
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('expected websocket', { status: 426 })
    }

    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    this.ctx.acceptWebSocket(server)

    return new Response(null, { status: 101, webSocket: client })
  }

  // --- helpers ------------------------------------------------------------

  private peers(): Array<{ socket: WebSocket; data: Attachment }> {
    const out: Array<{ socket: WebSocket; data: Attachment }> = []
    for (const socket of this.ctx.getWebSockets()) {
      const data = socket.deserializeAttachment() as Attachment | null
      if (data) out.push({ socket, data })
    }
    return out
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    try {
      socket.send(JSON.stringify(message))
    } catch {
      // Socket died between lookup and send; close handling will clean up.
    }
  }

  private broadcast(message: ServerMessage, exceptId?: string): void {
    for (const { socket, data } of this.peers()) {
      if (data.info.id !== exceptId) this.send(socket, message)
    }
  }

  // --- protocol -----------------------------------------------------------

  async webSocketMessage(socket: WebSocket, raw: ArrayBuffer | string): Promise<void> {
    if (typeof raw !== 'string') return

    let msg: ClientMessage
    try {
      msg = JSON.parse(raw) as ClientMessage
    } catch {
      return
    }

    const self = socket.deserializeAttachment() as Attachment | null

    if (msg.t === 'hello') {
      if (self) return
      if (msg.version !== PROTOCOL_VERSION) {
        this.send(socket, {
          t: 'error',
          code: 'version_mismatch',
          message: `Servidor fala v${PROTOCOL_VERSION}, cliente fala v${msg.version}.`
        })
        socket.close(1002, 'version mismatch')
        return
      }

      // Two cleanups before counting, both learned the hard way.
      //
      // A socket can be dead without the runtime having told us — the client
      // crashed, the laptop slept, the process was killed. Until it is
      // reaped its owner still occupies a slot and still shows in the room.
      for (const { socket: other, data } of this.peers()) {
        if (other.readyState > WebSocket.OPEN) {
          other.serializeAttachment(null)
          this.broadcast({ t: 'peerLeft', id: data.info.id })
        }
      }

      // And a client that reconnects is the SAME person, not a new one.
      // Without this the room filled up with duplicates of whoever had a
      // flaky connection — two `dellannu`, two `cyk`, each with a different
      // colour because each had a fresh peer id.
      for (const { socket: other, data } of this.peers()) {
        if (data.clientId !== msg.clientId) continue
        other.serializeAttachment(null)
        this.broadcast({ t: 'peerLeft', id: data.info.id })
        try {
          other.close(1000, 'replaced by reconnect')
        } catch {
          // Already gone; the attachment is cleared either way.
        }
      }

      const existing = this.peers()
      const limit = Number(this.env.MAX_PEERS_PER_ROOM ?? 8)
      if (existing.length >= limit) {
        this.send(socket, {
          t: 'error',
          code: 'room_full',
          message: `Sala cheia (${limit}). Mesh P2P nao escala alem disso.`
        })
        socket.close(1013, 'room full')
        return
      }

      const id = crypto.randomUUID()
      const info: PeerInfo = {
        id,
        clientId: msg.clientId,
        name: (msg.name || 'convidado').slice(0, 32),
        hue: hueFromId(id),
        joinedAt: Date.now()
      }
      const attachment: Attachment = {
        info,
        state: emptyPublishState(),
        clientId: msg.clientId
      }
      socket.serializeAttachment(attachment)

      let iceServers: RTCIceServerConfig[] = []
      try {
        iceServers = await resolveIceServers(this.env as unknown as IceEnv, id)
      } catch {
        // Never let an ICE provider outage block someone from joining; they
        // can still reach anyone on a direct path.
      }

      this.send(socket, {
        t: 'welcome',
        self: info,
        peers: existing.map((p) => ({ ...p.data.info, state: p.data.state })),
        iceServers
      })
      this.broadcast({ t: 'peerJoined', peer: info, state: attachment.state }, id)
      // Quem chega precisa saber o que a sala ja esta ouvindo. Sem isto a
      // radio so apareceria para quem estava presente quando ela foi ligada.
      // Publicado, e nao enviado so a quem chegou: a passagem por
      // `publishRadio` cruza a lista de ouvintes com quem esta de fato
      // conectado, entao a entrada de alguem tambem e o momento em que
      // fantasmas de sessoes anteriores somem da conta do voto.
      // SEMPRE, inclusive desligada. Quem entra precisa receber a verdade
      // desta sala para poder apagar o que trouxe da anterior — o estado da
      // radio e do cliente e vive enquanto o app viver, entao silencio aqui
      // significava a sala nova herdar a radio da sala velha.
      await this.publishRadio(await this.radio())
      this.report()
      return
    }

    if (!self) return

    switch (msg.t) {
      case 'publishState': {
        socket.serializeAttachment({ ...self, state: msg.state })
        this.broadcast({ t: 'peerState', id: self.info.id, state: msg.state }, self.info.id)
        // Starting or stopping a broadcast changes whether this room is
        // worth walking into, which is the most useful thing the list says.
        this.report()
        break
      }
      case 'radio': {
        await this.applyRadio(self.info.id, msg.action)
        break
      }
      case 'join': {
        const target = this.peers().find((p) => p.data.info.id === msg.to)
        if (target) this.send(target.socket, { t: 'join', from: self.info.id })
        break
      }
      case 'watchVideo': {
        const target = this.peers().find((p) => p.data.info.id === msg.to)
        if (target) {
          this.send(target.socket, {
            t: 'watchVideo',
            from: self.info.id,
            video: msg.video
          })
        }
        break
      }

      case 'leaveStream': {
        const target = this.peers().find((p) => p.data.info.id === msg.to)
        if (target) this.send(target.socket, { t: 'leaveStream', from: self.info.id })
        break
      }
      case 'signal': {
        const target = this.peers().find((p) => p.data.info.id === msg.to)
        if (target) {
          this.send(target.socket, {
            t: 'signal',
            from: self.info.id,
            dir: msg.dir,
            payload: msg.payload
          })
        }
        break
      }
      case 'ping': {
        // Older clients still send the JSON keepalive; newer ones use the
        // literal 'ping' that the runtime auto-answers without waking us.
        this.send(socket, { t: 'pong', ts: msg.ts })
        break
      }
      case 'bye': {
        await this.depart(socket, self)
        socket.close(1000, 'bye')
        break
      }
    }
  }

  // --- radio ---------------------------------------------------------------

  /**
   * O estado da radio, lido do armazenamento a cada vez.
   *
   * De proposito, e nao num campo da classe: a hibernacao destroi campos de
   * instancia, e foi exatamente assim que o nome da sala virou string vazia
   * para todo mundo. Mensagens de radio sao algumas por minuto; ler storage
   * nessa frequencia nao custa nada e e correto por construcao.
   */
  private async radio(): Promise<RadioState> {
    return (await this.ctx.storage.get<RadioState>('radio')) ?? emptyRadioState()
  }

  private async publishRadio(state: RadioState): Promise<void> {
    const limpo = this.sanear(state)
    await this.ctx.storage.put('radio', limpo)
    this.broadcast({ t: 'radio', state: limpo, now: Date.now() })
  }

  /**
   * Reconcilia a radio com quem esta REALMENTE na sala.
   *
   * Confiar no aviso de saida e confiar numa mensagem que pode nao chegar: um
   * socket que morre sem fechar direito, um handler que nao termina, um
   * cliente que reconecta e ganha id novo. Cada falha dessas deixava um
   * ouvinte fantasma, e ouvinte fantasma nunca vota — o quorum subia um
   * degrau por reconexao e a fila travava.
   *
   * A lista de sockets conectados e a unica fonte que nao mente, e ela esta
   * aqui do lado. Entao nada e deduzido de avisos: a cada publicacao o estado
   * e cruzado com ela.
   */
  private sanear(state: RadioState): RadioState {
    if (!state.on) return state

    const presentes = new Set(this.peers().map((p) => p.data.info.id))
    const listeners = state.listeners.filter((id) => presentes.has(id))
    if (listeners.length === 0) return emptyRadioState()

    const host = state.host && presentes.has(state.host) ? state.host : listeners[0]
    return Room.avancarVencidas({ ...state, listeners, host }, Date.now())
  }

  /**
   * Passa adiante o que ja deveria ter acabado.
   *
   * Quem avanca a fila normalmente e quem comanda, pelo fim do proprio
   * tocador. Isso falha de tres jeitos: o host sai, o host fecha o app, ou
   * ninguem estava tocando aquela faixa de fato. O relogio do servidor segue
   * correndo de qualquer forma, e o resultado era entrar na sala e encontrar
   * uma musica com posicao maior que a duracao — que o YouTube, sem saber o
   * que fazer com um `start` alem do fim, recomeca do zero.
   *
   * O limite de passos existe porque uma sala parada a noite inteira nao
   * pode virar um laco de mil iteracoes na primeira pessoa que entrar.
   */
  private static avancarVencidas(state: RadioState, now: number): RadioState {
    let atual = state
    for (let passo = 0; passo < 50; passo++) {
      if (atual.playing < 0 || atual.paused) return atual
      const faixa = atual.queue[atual.playing]
      if (!faixa) return atual

      if (faixa.durationMs <= 0) return atual
      if (now - atual.startedAt <= faixa.durationMs + 2000) return atual
      // Comeca a seguinte de onde a anterior terminou, e nao "agora": com
      // varias faixas vencidas de uma vez, ancorar em agora daria a ultima
      // delas uma posicao zero que nunca existiu.
      atual = Room.start(atual, atual.playing + 1, atual.startedAt + faixa.durationMs)
    }
    return atual
  }

  /** Comeca a faixa `index` agora. */
  private static start(state: RadioState, index: number, now: number): RadioState {
    const valido = index >= 0 && index < state.queue.length
    // A que sai vai para o historico, se de fato tocou.
    const saindo = state.playing >= 0 ? state.queue[state.playing] : null
    const played =
      saindo && saindo.id !== state.queue[index]?.id
        ? [saindo, ...state.played.filter((t) => t.id !== saindo.id)].slice(0, 10)
        : state.played
    return {
      ...state,
      played,
      playing: valido ? index : -1,
      paused: false,
      startedAt: valido ? now : 0,
      positionMs: 0
    }
  }

  /**
   * Poe uma faixa na fila alternando entre as pessoas.
   *
   * A volta de quem chega e quantas faixas PENDENTES essa pessoa ja tem. A
   * fila pendente fica ordenada por (volta, chegada), entao a segunda musica
   * de alguem so toca depois de todo mundo ter tocado a primeira.
   *
   * O que ja tocou e o que esta tocando nao sao reordenados: mexer no indice
   * `playing` no meio de uma musica trocaria a faixa debaixo de quem esta
   * ouvindo.
   */
  private static enfileirar(state: RadioState, track: RadioTrack): RadioState {
    const corte = state.playing >= 0 ? state.playing + 1 : 0
    const passado = state.queue.slice(0, corte)
    const pendentes = state.queue.slice(corte)

    const seq = state.queue.reduce((maior, t) => Math.max(maior, t.seq), 0) + 1

    // A que TOCA AGORA conta como a volta zero de quem a pos.
    //
    // Sem isso, a segunda musica de quem comecou a fila entrava tambem na
    // volta zero — e por chegar antes, furava a primeira de todo mundo. A
    // fila alternava a partir da terceira pessoa e ninguem entendia por que.
    const tocando = state.playing >= 0 ? state.queue[state.playing] : null
    const nesta = tocando?.addedBy === track.addedBy ? 1 : 0
    const round = nesta + pendentes.filter((t) => t.addedBy === track.addedBy).length
    const nova = { ...track, round, seq }

    const fila = [...pendentes, nova].sort((a, b) => a.round - b.round || a.seq - b.seq)
    return { ...state, queue: [...passado, ...fila].slice(0, 200) }
  }

  async applyRadio(peerId: string, action: RadioAction): Promise<void> {
    const now = Date.now()
    let state = await this.radio()
    // Nada de dono do controle. Quem esta na radio manda nela — pausar,
    // pular e voltar sao de todos, e a sala resolve no grito como sempre
    // resolveu. `host` sobrou para uma coisa so: desligar e saber a quem
    // passar quando alguem sai.
    const host = state.host === peerId

    switch (action.do) {
      case 'sync':
        this.broadcast({ t: 'radio', state, now })
        return

      case 'on': {
        if (state.on) {
          // Ja ligada: entrar e so passar a ouvir.
          state = { ...state, listeners: [...new Set([...state.listeners, peerId])] }
          break
        }
        state = { ...emptyRadioState(), on: true, host: peerId, listeners: [peerId] }
        break
      }

      case 'off': {
        if (!host) return
        state = emptyRadioState()
        break
      }

      case 'add': {
        if (!state.on) return
        if (state.queue.some((t) => t.videoId === action.track.videoId && t.id !== action.track.id)) {
          // Ja esta na fila. Pedir de novo nao e pedir outra vez.
          return
        }
        const antes = state.playing
        state = Room.enfileirar(state, action.track)
        // Nada tocando e alguem acabou de por musica: comeca por ela.
        if (antes < 0) state = Room.start(state, state.queue.length - 1, now)
        break
      }

      case 'remove': {
        const i = state.queue.findIndex((t) => t.id === action.id)
        if (i < 0) return
        if (!host && state.queue[i].addedBy !== peerId) return
        const fila = state.queue.filter((_, n) => n !== i)
        if (i === state.playing) {
          state = Room.start({ ...state, queue: fila }, i < fila.length ? i : -1, now)
        } else {
          const playing = i < state.playing ? state.playing - 1 : state.playing
          state = { ...state, queue: fila, playing }
        }
        break
      }

      case 'play': {
        if (!state.paused || state.playing < 0) return
        // Retomar e recuar o inicio ate onde a faixa parou, para que a conta
        // "agora menos inicio" continue dando a mesma posicao.
        state = { ...state, paused: false, startedAt: now - state.positionMs }
        break
      }

      case 'pause': {
        if (state.paused || state.playing < 0) return
        state = { ...state, paused: true, positionMs: now - state.startedAt }
        break
      }

      case 'next': {
        // Confirmacao de qual faixa o pedido queria passar: varios
        // tocadores chegam ao fim juntos e todos pedem o mesmo avanco.
        if (action.from !== undefined && action.from !== state.playing) return
        state = Room.start(state, state.playing + 1, now)
        break
      }

      case 'prev': {
        if (state.playing < 0) return
        state = Room.start(state, Math.max(0, state.playing - 1), now)
        break
      }

      case 'duration': {
        const fila = state.queue.map((t) =>
          t.id === action.id && t.durationMs === 0
            ? { ...t, durationMs: Math.max(0, Math.round(action.durationMs)) }
            : t
        )
        state = { ...state, queue: fila }
        break
      }

      case 'listening': {
        const ouvintes = new Set(state.listeners)
        if (action.on) ouvintes.add(peerId)
        else ouvintes.delete(peerId)
        state = { ...state, listeners: [...ouvintes] }
        break
      }
    }

    await this.publishRadio(state)
  }

  /**
   * Alguem saiu da sala.
   *
   * Tres coisas de uma vez: deixa de ouvir, deixa de votar, e larga o comando
   * se era dele. O comando vai para o primeiro ouvinte que sobrou — e se nao
   * sobrou nenhum, a radio desliga em vez de ficar tocando para a sala vazia.
   */
  private async radioDepart(peerId: string): Promise<void> {
    const state = await this.radio()
    if (!state.on) return
    if (!state.listeners.includes(peerId) && state.host !== peerId) return

    const listeners = state.listeners.filter((id) => id !== peerId)
    if (listeners.length === 0) {
      await this.publishRadio(emptyRadioState())
      return
    }

    const host = state.host === peerId ? listeners[0] : state.host
    await this.publishRadio({ ...state, listeners, host })
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    const self = socket.deserializeAttachment() as Attachment | null
    if (self) await this.depart(socket, self)
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    const self = socket.deserializeAttachment() as Attachment | null
    if (self) await this.depart(socket, self)
  }

  private async depart(socket: WebSocket, self: Attachment): Promise<void> {
    // Clearing the attachment is what makes this idempotent: an explicit
    // `bye` followed by the socket closing must not announce two departures.
    socket.serializeAttachment(null)
    this.broadcast({ t: 'peerLeft', id: self.info.id })
    // Sair e deixar de ouvir, deixar de votar e, se era seu, largar o
    // comando. Um voto de quem ja foi embora trava a fila para sempre.
    // Aguardado, e nao disparado e esquecido: um Durable Object pode
    // suspender assim que o handler retorna, e a promessa solta morria sem
    // nunca gravar. O resultado era o quorum do voto subindo para sempre,
    // porque quem saia continuava contando como ouvinte.
    await this.radioDepart(self.info.id)
    this.report()
  }
}
