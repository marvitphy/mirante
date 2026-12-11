import type { JSX } from 'react'

import { IconMusic, IconPause, IconPlay, IconSkip } from '../components/icons'
import type { Radio } from '../rtc/radio'

/**
 * A radio sobre o jogo.
 *
 * Uma pilula no alto da tela, apagada ate o mouse chegar perto. Ela existe
 * porque o momento em que alguem mais quer pular uma musica e exatamente o
 * momento em que a janela do Mirante nao esta na frente — e alt-tabbar para
 * trocar de faixa e sair da partida.
 *
 * Os botoes so respondem no modo interativo da folha, como todo o resto do
 * overlay: fora dele o clique atravessa para o jogo, que e o comportamento
 * que faz uma camada sobre um jogo ser utilizavel.
 */

interface Props {
  radio: Radio
  interactive: boolean
}

export function RadioWidget({ radio, interactive }: Props): JSX.Element | null {
  const estado = radio.snapshot
  const faixa = radio.track
  if (!estado.on || !faixa || !radio.listening) return null

  const progresso = faixa.durationMs
    ? Math.min(100, (radio.position() / faixa.durationMs) * 100)
    : 0

  return (
    <div className={`tm-radiow${interactive ? ' tm-radiow--viva' : ''}`}>
      <span className="tm-radiow__nota">
        <IconMusic size={13} />
      </span>
      <span className="tm-radiow__nome" title={faixa.title}>
        {faixa.title}
      </span>

      {interactive ? (
        <span className="tm-radiow__botoes">
          <button
            type="button"
            onClick={() => (estado.paused ? radio.tocar() : radio.pausar())}
            title="Tocar ou pausar"
          >
            {estado.paused ? <IconPlay size={12} /> : <IconPause size={12} />}
          </button>
          <button
            type="button"
            onClick={() => radio.proxima()}
            title="Próxima"
          >
            <IconSkip size={12} />
          </button>
        </span>
      ) : null}

      <span className="tm-radiow__trilho">
        <span className="tm-radiow__preenche" style={{ width: `${progresso}%` }} />
      </span>
    </div>
  )
}
