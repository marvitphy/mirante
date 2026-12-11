import {
  emptyRadioState,
  type RadioAction,
  type RadioState,
  type RadioTrack
} from '../../../shared/protocol'
import { DEFAULT_PEER_AUDIO, type PeerAudio } from './audio-mixer'

/**
 * A rádio da sala.
 *
 * Uma fila de vídeos do YouTube que todo mundo ouve junto. O estado — o que
 * toca, desde quando, quem está ouvindo — vive no servidor, porque é o único
 * lugar que todos os clientes enxergam igual. Aqui mora só o tocador.
 *
 * ## Cada um toca a própria cópia
 *
 * O áudio de um iframe de outra origem não entra no Web Audio: não há como
 * capturá-lo e retransmiti-lo. Isso parece uma limitação e é uma vantagem —
 * ninguém gasta banda servindo música para os outros, e a sala não perde o
 * som quando quem escolheu fecha o app. O que viaja pela rede é só a POSIÇÃO.
 *
 * Sincronizar isso exige muito menos precisão do que parece: cada pessoa está
 * na sua casa, ninguém ouve duas caixas ao mesmo tempo. Um segundo de
 * diferença é invisível, e é por isso que não existe relógio de alta precisão
 * aqui — só o `startedAt` do servidor e uma correção quando a deriva passa de
 * um segundo.
 *
 * ## Por que a API oficial, e não `postMessage` na mão
 *
 * A versão anterior falava com o iframe por um protocolo não documentado. Ele
 * nunca respondeu: `infoDelivery` não chegava, então a correção de sincronia
 * comparava contra uma posição fantasma e mandava `seekTo` além do fim a cada
 * segundo — o vídeo recomeçava para sempre. A API oficial entrega `onReady`,
 * `onStateChange` e `getCurrentTime()`, que é exatamente o que faltava.
 *
 * O preço é `script-src` aceitar youtube.com. `connect-src` e `img-src`
 * continuam fechados — a miniatura vem pelo processo principal como `data:`
 * URL, então o script deles não ganha nenhum canal de saída.
 */

const API_SRC = 'https://www.youtube.com/iframe_api'
/** Acima disto a posição é corrigida. Abaixo, ninguém percebe. */
const DERIVA_MAX_MS = 1000
/** Perto do fim, procurar posição é o mesmo que recomeçar. */
const BEIRA_DO_FIM_MS = 2000
const RELOGIO_MS = 1000

/** Estados do tocador do YouTube que nos interessam. */
const ENDED = 0
const PLAYING = 1

interface YTPlayer {
  loadVideoById(opts: { videoId: string; startSeconds?: number }): void
  playVideo(): void
  pauseVideo(): void
  stopVideo(): void
  seekTo(seconds: number, allowSeekAhead: boolean): void
  setVolume(volume: number): void
  getCurrentTime(): number
  getDuration(): number
  destroy(): void
}

interface YTNamespace {
  Player: new (
    el: HTMLElement,
    opts: {
      height: string
      width: string
      playerVars: Record<string, string | number>
      events: {
        onReady: () => void
        onStateChange: (event: { data: number }) => void
        onError?: (event: { data: number }) => void
      }
    }
  ) => YTPlayer
}

declare global {
  interface Window {
    YT?: YTNamespace
    onYouTubeIframeAPIReady?: () => void
  }
}

/** Carrega a API uma vez por janela, e devolve a mesma promessa depois. */
let apiPronta: Promise<YTNamespace> | null = null
function carregarApi(): Promise<YTNamespace> {
  if (apiPronta) return apiPronta
  apiPronta = new Promise<YTNamespace>((resolve, reject) => {
    if (window.YT?.Player) {
      resolve(window.YT)
      return
    }
    window.onYouTubeIframeAPIReady = (): void => {
      if (window.YT?.Player) resolve(window.YT)
      else reject(new Error('YT carregou sem Player'))
    }
    const script = document.createElement('script')
    script.src = API_SRC
    script.async = true
    script.onerror = (): void => reject(new Error('nao consegui carregar a API do YouTube'))
    document.head.appendChild(script)
  })
  return apiPronta
}

export interface RadioHandlers {
  send: (action: RadioAction) => void
  onChange: () => void
}

/** O id de um link do YouTube, em qualquer das formas que ele tem. */
export function youtubeId(texto: string): string | null {
  const limpo = texto.trim()
  if (/^[\w-]{11}$/.test(limpo)) return limpo
  let url: URL
  try {
    url = new URL(limpo)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^www\./, '')
  if (host === 'youtu.be') {
    const id = url.pathname.slice(1)
    return /^[\w-]{11}$/.test(id) ? id : null
  }
  if (!/^(m\.|music\.)?youtube(-nocookie)?\.com$/.test(host)) return null
  const v = url.searchParams.get('v')
  if (v && /^[\w-]{11}$/.test(v)) return v
  const caminho = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/)
  return caminho ? caminho[1] : null
}

/** A capa de um vídeo, em `data:` URL, buscada fora do CSP do renderer. */
async function capa(videoId: string): Promise<string | null> {
  try {
    return await window.mirante.radio.youtubeThumb(videoId)
  } catch {
    return null
  }
}

export class Radio {
  private state: RadioState = emptyRadioState()
  private self: string | null = null
  /** Hora do servidor menos a nossa. Tudo que é posição passa por aqui. */
  private offset = 0

  private player: YTPlayer | null = null
  private host: HTMLDivElement | null = null
  private pronto = false
  private carregado: string | null = null
  private acabouNoPlayer = false
  private relogio: number | null = null

  /** Já pedimos para entrar nesta sala. Uma vez basta. */
  private entrouSozinho = false
  /** Saiu por vontade própria — a entrada automática respeita isso. */
  private saiuDeProposito = false

  /**
   * Música de fundo começa baixa.
   *
   * O padrão de voz é para quem quer estar na frente. Música enquanto se
   * conversa quer estar atrás: alta demais, a primeira coisa que todo mundo
   * faz é correr atrás do controle.
   */
  private volume: PeerAudio = { ...DEFAULT_PEER_AUDIO, volume: 0.3 }

  /** Capas por vídeo, em `data:`. Buscar de novo é tocar o disco à toa. */
  private readonly capas = new Map<string, string | null>()
  private ultimaMarca = ''

  constructor(private readonly handlers: RadioHandlers) {}

  // --- leitura -------------------------------------------------------------

  get snapshot(): RadioState {
    return this.state
  }

  get track(): RadioTrack | null {
    return this.state.playing >= 0 ? (this.state.queue[this.state.playing] ?? null) : null
  }

  /** O que ainda não tocou, na ordem em que vai tocar. */
  get pendentes(): RadioTrack[] {
    return this.state.queue.slice(this.state.playing + 1)
  }

  get listening(): boolean {
    return this.self !== null && this.state.listeners.includes(this.self)
  }

  get audio(): PeerAudio {
    return this.volume
  }

  /** A capa do que está tocando, se já tiver chegado. */
  capaDe(videoId: string | undefined): string | null {
    if (!videoId) return null
    const guardada = this.capas.get(videoId)
    if (guardada !== undefined) return guardada
    this.capas.set(videoId, null)
    void capa(videoId).then((url) => {
      this.capas.set(videoId, url)
      if (url) this.handlers.onChange()
    })
    return null
  }

  /**
   * Em que posição da fila está a próxima música desta pessoa.
   *
   * Numa fila de trinta, saber que a sua é a terceira é a diferença entre
   * esperar e ficar perguntando.
   */
  get minhaVez(): number | null {
    if (!this.self) return null
    const i = this.pendentes.findIndex((t) => t.addedBy === this.self)
    return i < 0 ? null : i + 1
  }

  /**
   * Este lado avisa quando a faixa acaba.
   *
   * Todo mundo toca a própria cópia, então todos chegam ao fim juntos — mas
   * um aviso basta, e escolher um responsável é mais honesto do que mandar
   * todos e desempatar depois.
   */
  private get conduzo(): boolean {
    if (!this.self) return false
    const dono = this.state.listeners.includes(this.state.host ?? '')
      ? this.state.host
      : this.state.listeners[0]
    return dono === this.self
  }

  /** Onde a faixa atual está, em milissegundos. */
  position(): number {
    if (this.state.playing < 0) return 0
    if (this.state.paused) return this.state.positionMs
    return Math.max(0, Date.now() + this.offset - this.state.startedAt)
  }

  // --- comandos ------------------------------------------------------------

  setSelf(peerId: string | null): void {
    // Trocar de sala zera tudo: o estado da rádio é da SALA, e este objeto
    // vive enquanto o app viver. Sem isto, sair de uma e entrar em outra
    // levava junto a fila e a faixa da anterior.
    if (peerId !== this.self) this.reset()
    this.self = peerId
  }

  ligar(): void {
    this.handlers.send({ do: 'on' })
  }

  desligar(): void {
    this.handlers.send({ do: 'off' })
  }

  ouvir(on: boolean): void {
    this.saiuDeProposito = !on
    this.handlers.send({ do: 'listening', on })
  }

  tocar(): void {
    this.handlers.send({ do: 'play' })
  }

  pausar(): void {
    this.handlers.send({ do: 'pause' })
  }

  proxima(): void {
    this.handlers.send({ do: 'next' })
  }

  anterior(): void {
    this.handlers.send({ do: 'prev' })
  }

  remover(id: string): void {
    this.handlers.send({ do: 'remove', id })
  }

  setAudio(patch: Partial<PeerAudio>): void {
    this.volume = { ...this.volume, ...patch }
    this.aplicarVolume()
  }

  /**
   * Põe um link na fila. Devolve o título, ou null se não for do YouTube.
   *
   * O título vem pelo processo principal: abrir `connect-src` para https
   * devolveria ao MediaPipe o canal que o CSP fecha.
   */
  async adicionar(texto: string, quem: string, nome: string): Promise<string | null> {
    const videoId = youtubeId(texto)
    if (!videoId) return null

    let title = `YouTube ${videoId}`
    try {
      const encontrado = await window.mirante.radio.youtubeTitle(videoId)
      if (encontrado) title = encontrado
    } catch {
      // Sem título dá para viver; sem música não.
    }

    this.handlers.send({
      do: 'add',
      track: {
        id: crypto.randomUUID(),
        videoId,
        title,
        durationMs: 0,
        addedBy: quem,
        addedByName: nome,
        round: 0,
        seq: 0
      }
    })
    void this.capaDe(videoId)
    return title
  }

  // --- estado vindo do servidor -------------------------------------------

  applyState(state: RadioState, serverNow: number): void {
    // Uma estimativa só, sem ida e volta: a tolerância é de um segundo, e
    // metade de um round-trip fica muito abaixo disso.
    this.offset = serverNow - Date.now()
    this.state = state

    if (!state.on) {
      this.saiuDeProposito = false
      this.entrouSozinho = false
    } else if (
      this.self &&
      !state.listeners.includes(this.self) &&
      !this.saiuDeProposito &&
      // Uma vez por sala. O servidor reconcilia a lista de ouvintes com quem
      // está conectado; se ele e este lado discordarem por um instante,
      // pedir de novo a cada mensagem vira os dois empurrando um ao outro.
      !this.entrouSozinho
    ) {
      this.entrouSozinho = true
      this.handlers.send({ do: 'listening', on: true })
    }

    const marca = `${state.playing}:${this.track?.id ?? '-'}:${state.paused}`
    if (marca !== this.ultimaMarca) {
      this.ultimaMarca = marca
      console.warn(
        `[radio] toca=${state.playing} "${this.track?.title ?? '-'}"` +
          ` pausada=${state.paused} pos=${(this.position() / 1000).toFixed(1)}s` +
          ` fila=${state.queue.length} ouvintes=${state.listeners.length}` +
          ` conduzo=${this.conduzo}`
      )
    }

    if (this.track) void this.capaDe(this.track.videoId)
    void this.sincronizar()
    this.handlers.onChange()
  }

  /**
   * Perdemos o servidor.
   *
   * Calar na hora, e não seguir tocando com o último estado conhecido. Som
   * que continua depois que a sala sumiu não é resiliência: é uma rádio que
   * só existe para uma pessoa, e que vai brigar com a verdade assim que a
   * conexão voltar.
   */
  desconectado(): void {
    this.parar()
    this.entrouSozinho = false
  }

  dispose(): void {
    this.reset()
  }

  private reset(): void {
    this.parar()
    this.state = emptyRadioState()
    this.saiuDeProposito = false
    this.entrouSozinho = false
    this.offset = 0
    this.ultimaMarca = ''
  }

  // --- tocador -------------------------------------------------------------

  private async sincronizar(): Promise<void> {
    const faixa = this.track
    if (!faixa || !this.listening) {
      this.parar()
      return
    }

    const player = await this.garantirPlayer()
    if (!player) return

    if (this.carregado !== faixa.videoId) {
      this.carregado = faixa.videoId
      this.acabouNoPlayer = false
      player.loadVideoById({
        videoId: faixa.videoId,
        startSeconds: this.position() / 1000
      })
      this.aplicarVolume()
    }

    if (!this.pronto) return
    if (this.state.paused) player.pauseVideo()
    else player.playVideo()
    this.garantirRelogio()
  }

  private async garantirPlayer(): Promise<YTPlayer | null> {
    if (this.player) return this.player
    if (this.host) return null // já está nascendo

    const host = document.createElement('div')
    // Fora da tela e NÃO `display:none`: um iframe que não é renderizado
    // pode ser suspenso pelo navegador, e tocador suspenso não toca.
    host.style.cssText =
      'position:fixed;left:-9999px;top:0;width:320px;height:180px;opacity:0;pointer-events:none'
    document.body.appendChild(host)
    this.host = host

    try {
      const YT = await carregarApi()
      this.player = new YT.Player(host, {
        height: '180',
        width: '320',
        playerVars: { autoplay: 1, controls: 0, playsinline: 1, rel: 0, modestbranding: 1 },
        events: {
          onReady: () => {
            this.pronto = true
            this.aplicarVolume()
            void this.sincronizar()
          },
          onStateChange: (event) => {
            if (event.data === PLAYING) this.acabouNoPlayer = false
            if (event.data !== ENDED) return
            this.acabouNoPlayer = true
            if (this.conduzo) this.handlers.send({ do: 'next', from: this.state.playing })
          },
          onError: () => {
            // Vídeo removido, privado, ou bloqueado por região. Ficar
            // parado nele travaria a fila para a sala inteira.
            console.warn('[radio] o video nao pode ser tocado, passando adiante')
            if (this.conduzo) this.handlers.send({ do: 'next', from: this.state.playing })
          }
        }
      })
    } catch (error) {
      console.warn('[radio] API do YouTube nao carregou:', String(error))
      host.remove()
      this.host = null
    }
    return null
  }

  private aplicarVolume(): void {
    if (!this.player || !this.pronto) return
    // O YouTube vai até 100 e nada além; acima disso o controle é mentira.
    const nivel = this.volume.muted ? 0 : Math.round(Math.min(1, this.volume.volume) * 100)
    this.player.setVolume(nivel)
  }

  private parar(): void {
    if (this.relogio !== null) {
      window.clearInterval(this.relogio)
      this.relogio = null
    }
    this.carregado = null
    this.acabouNoPlayer = false
    try {
      this.player?.stopVideo()
    } catch {
      // Tocador já destruído pela janela; nada a parar.
    }
  }

  private garantirRelogio(): void {
    if (this.relogio !== null) return
    this.relogio = window.setInterval(() => this.conferir(), RELOGIO_MS)
  }

  /**
   * A cada segundo: mover a barra, e corrigir a posição se ela saiu do lugar.
   *
   * Nunca corrigir perto do fim. Procurar posição ali é o mesmo que
   * recomeçar — e foi exatamente assim que uma música terminada virou um
   * reinício eterno.
   */
  private conferir(): void {
    this.handlers.onChange()

    const faixa = this.track
    const player = this.player
    if (!faixa || !player || !this.pronto || this.state.paused) return

    const alvo = this.position()
    const fim = faixa.durationMs

    if (fim === 0) {
      const duracao = player.getDuration()
      if (duracao > 0) {
        this.handlers.send({ do: 'duration', id: faixa.id, durationMs: duracao * 1000 })
      }
    }

    if (this.acabouNoPlayer) return
    if (fim > 0 && alvo >= fim - BEIRA_DO_FIM_MS) return

    const aqui = player.getCurrentTime() * 1000
    if (Math.abs(aqui - alvo) > DERIVA_MAX_MS) player.seekTo(alvo / 1000, true)
  }
}
