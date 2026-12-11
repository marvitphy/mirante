import { useEffect, useRef, useState, type JSX } from 'react'

import { formatClock } from '../lib/format'
import { hueFromId } from '../../../shared/protocol'
import { youtubeId, type Radio } from '../rtc/radio'
import { VolumeSlider } from './volume-slider'
import { IconCaret, IconMusic, IconPause, IconPlay, IconPrev, IconSkip } from './icons'

/**
 * A rádio, no rodapé do palco.
 *
 * Uma faixa de 52px ancorada no chão da imagem — o formato que todo tocador
 * do mundo usa, e pelo motivo certo: controle de mídia é largo e raso.
 * Clicar expande para cima com a fila inteira.
 *
 * A versão anterior era um cartão quadrado flutuando no canto. Numa coluna
 * de 260px nada daquilo cabia, e o que sobrava era um formulário empilhado
 * às pressas com um parágrafo explicando o próprio comportamento.
 *
 * Nada aqui explica nada. A capa diz que música é, a cor do ponto diz de
 * quem é, a barra diz quanto falta.
 */

interface Props {
  radio: Radio
  self: string | null
  selfName: string
  /** O chrome do player. A faixa não some com ele — apaga. */
  visible: boolean
}

export function RadioBar({ radio, self, selfName, visible }: Props): JSX.Element | null {
  const [aberto, setAberto] = useState(false)
  const [link, setLink] = useState('')
  const [erro, setErro] = useState<string | null>(null)
  const campo = useRef<HTMLInputElement>(null)

  const estado = radio.snapshot
  const faixa = radio.track
  const capa = radio.capaDe(faixa?.videoId)
  const pendentes = radio.pendentes
  const minhaVez = radio.minhaVez

  const por = async (texto: string): Promise<boolean> => {
    if (!self) return false
    setErro(null)
    const titulo = await radio.adicionar(texto, self, selfName)
    if (!titulo) {
      setErro('Isso não é um link do YouTube.')
      return false
    }
    setLink('')
    return true
  }

  // Colar em qualquer lugar da sala põe a música na fila. É o atalho que
  // quem vive no teclado procura primeiro e quase nunca encontra.
  useEffect(() => {
    if (!estado.on || !self) return
    const aoColar = (event: ClipboardEvent): void => {
      const alvo = event.target as HTMLElement | null
      if (alvo && /^(INPUT|TEXTAREA)$/.test(alvo.tagName)) return
      const texto = event.clipboardData?.getData('text') ?? ''
      if (!youtubeId(texto)) return
      event.preventDefault()
      setAberto(true)
      void por(texto)
    }
    const aoSoltar = (event: DragEvent): void => {
      const texto = event.dataTransfer?.getData('text') ?? ''
      if (!youtubeId(texto)) return
      event.preventDefault()
      setAberto(true)
      void por(texto)
    }
    const naoAbrir = (event: DragEvent): void => event.preventDefault()

    window.addEventListener('paste', aoColar)
    window.addEventListener('drop', aoSoltar)
    window.addEventListener('dragover', naoAbrir)
    return () => {
      window.removeEventListener('paste', aoColar)
      window.removeEventListener('drop', aoSoltar)
      window.removeEventListener('dragover', naoAbrir)
    }
  })

  if (!self) return null

  const campoLink = (
    <div className="tm-radio__campo">
      <input
        ref={campo}
        className="tm-radio__link"
        value={link}
        onChange={(event) => {
          setLink(event.target.value)
          setErro(null)
        }}
        onPaste={(event) => {
          const texto = event.clipboardData.getData('text')
          if (!youtubeId(texto)) return
          event.preventDefault()
          void por(texto)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void por(link)
        }}
        placeholder="cole um link do YouTube"
        spellCheck={false}
        aria-label="Link do YouTube"
      />
      <button
        type="button"
        className="tm-radio__add"
        onClick={() => void por(link)}
        disabled={link.trim().length === 0}
      >
        Adicionar
      </button>
    </div>
  )

  return (
    <section
      className={`tm-radio${aberto ? ' is-open' : ''}${visible ? '' : ' is-dim'}`}
      aria-label="Rádio da sala"
    >
      {aberto ? (
        <div className="tm-radio__gaveta">
          <header className="tm-radio__cab">
            <h2 className="tm-radio__titulo">A seguir</h2>
            <span className="tm-radio__conta num">{pendentes.length}</span>
            {minhaVez !== null ? (
              <span className="tm-radio__vez">sua, em {minhaVez}º</span>
            ) : null}
            <button
              type="button"
              className="tm-radio__sair"
              onClick={() => radio.ouvir(!radio.listening)}
            >
              {radio.listening ? 'sair da rádio' : 'entrar'}
            </button>
            <button type="button" className="tm-radio__sair" onClick={() => radio.desligar()}>
              desligar
            </button>
          </header>

          {pendentes.length > 0 ? (
            <ol className="tm-radio__fila">
              {pendentes.map((t, i) => (
                <li
                  key={t.id}
                  className="tm-radio__item"
                  style={{ '--delay': `${Math.min(i, 8) * 40}ms` } as React.CSSProperties}
                >
                  <span
                    className="tm-radio__dono"
                    style={{ background: `hsl(${hueFromId(t.addedBy)} 70% 62%)` }}
                    title={t.addedByName}
                  />
                  <span className="tm-radio__nome">{t.title}</span>
                  <span className="tm-radio__dur num">{formatClock(t.durationMs)}</span>
                  <button
                    type="button"
                    className="tm-radio__tirar"
                    onClick={() => radio.remover(t.id)}
                    aria-label={`Tirar ${t.title} da fila`}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            <p className="tm-radio__vazia">Ninguém pôs a próxima ainda.</p>
          )}

          {campoLink}
          {erro ? <p className="tm-radio__erro">{erro}</p> : null}

          {estado.played.length > 0 ? (
            <details className="tm-radio__antes">
              <summary>Tocaram antes</summary>
              <ol>
                {estado.played.map((t) => (
                  <li key={t.id}>
                    <span
                      className="tm-radio__dono"
                      style={{ background: `hsl(${hueFromId(t.addedBy)} 70% 62%)` }}
                    />
                    <span className="tm-radio__nome">{t.title}</span>
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
        </div>
      ) : null}

      <div className="tm-radio__barra">
        {!estado.on ? (
          <button type="button" className="tm-radio__ligar" onClick={() => radio.ligar()}>
            <IconMusic size={16} />
            <span>Ligar a rádio</span>
          </button>
        ) : (
          <>
            <span className="tm-radio__capa" aria-hidden="true">
              {capa ? <img src={capa} alt="" /> : <IconMusic size={18} />}
            </span>

            <span className="tm-radio__quem">
              <span className="tm-radio__faixa">{faixa?.title ?? 'Nada tocando'}</span>
              {faixa ? (
                <span className="tm-radio__pos">
                  <span
                    className="tm-radio__dono"
                    style={{ background: `hsl(${hueFromId(faixa.addedBy)} 70% 62%)` }}
                  />
                  {faixa.addedByName}
                  <span className="num">
                    {formatClock(radio.position())} / {formatClock(faixa.durationMs)}
                  </span>
                </span>
              ) : (
                <span className="tm-radio__pos">cole um link para começar</span>
              )}
            </span>

            {faixa ? (
              <span className="tm-radio__botoes">
                <button
                  type="button"
                  className="tm-radio__bt"
                  onClick={() => radio.anterior()}
                  aria-label="Anterior"
                >
                  <IconPrev size={16} />
                </button>
                <button
                  type="button"
                  className="tm-radio__bt tm-radio__bt--toca"
                  onClick={() => (estado.paused ? radio.tocar() : radio.pausar())}
                  aria-label={estado.paused ? 'Tocar' : 'Pausar'}
                >
                  {estado.paused ? <IconPlay size={16} /> : <IconPause size={16} />}
                </button>
                <button
                  type="button"
                  className="tm-radio__bt"
                  onClick={() => radio.proxima()}
                  aria-label="Próxima"
                >
                  <IconSkip size={16} />
                </button>
              </span>
            ) : null}

            <span className="tm-radio__vol">
              <VolumeSlider
                volume={radio.audio.volume}
                muted={radio.audio.muted}
                onVolume={(volume) => radio.setAudio({ volume, muted: false })}
                onToggleMute={() => radio.setAudio({ muted: !radio.audio.muted })}
                max={1}
                compact
              />
            </span>

            {!aberto && !faixa ? <span className="tm-radio__inline">{campoLink}</span> : null}

            <button
              type="button"
              className="tm-radio__gancho"
              onClick={() => setAberto((v) => !v)}
              aria-expanded={aberto}
              aria-label={aberto ? 'Fechar a fila' : 'Abrir a fila'}
            >
              {pendentes.length > 0 ? (
                <span className="tm-radio__conta num">{pendentes.length}</span>
              ) : null}
              <IconCaret size={16} className="tm-radio__seta" />
            </button>
          </>
        )}

        {faixa && faixa.durationMs > 0 ? (
          <span className="tm-radio__trilho" aria-hidden="true">
            <span
              className="tm-radio__enche"
              style={{ width: `${Math.min(100, (radio.position() / faixa.durationMs) * 100)}%` }}
            />
          </span>
        ) : null}
      </div>
    </section>
  )
}
