import { join } from 'node:path'
import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'

import { log } from './log'

/**
 * O Mirante na bandeja.
 *
 * Existe por duas razoes que chegaram juntas. A primeira e que fechar a
 * janela nunca deveria ter sido o mesmo que sair da sala: a sala tem o botao
 * SAIR, que e explicito e diz o que faz. A segunda e a radio — musica que
 * para porque alguem clicou no X da janela e musica que para sem motivo.
 *
 * Entao o X esconde, a bandeja mostra o que esta tocando, e sair do programa
 * e um item de menu que diz "Sair do Mirante". A primeira vez que a janela
 * some, um balao avisa onde ela foi; nenhuma das vezes seguintes, porque
 * repetir um aviso que a pessoa ja entendeu e so barulho.
 */

interface Agora {
  on: boolean
  paused: boolean
  title: string | null
  /** Se ESTA pessoa pode comandar o transporte. */
  canControl: boolean
}

let tray: Tray | null = null
let avisou = false
let estado: Agora = { on: false, paused: false, title: null, canControl: false }

/** Marcado antes de sair de verdade, para o X parar de esconder. */
let saindo = false

export function encerrando(): boolean {
  return saindo
}

function icone(): Electron.NativeImage {
  // O mesmo desenho da janela, reduzido. A bandeja do Windows pede 16px em
  // 100% de escala e o Electron cuida do resto a partir de uma imagem maior.
  // `build/` nao existe no app empacotado: ele vira recurso do executavel,
  // que serve a janela e nao a bandeja. Por isso o PNG viaja como
  // extraResource e e procurado em dois lugares.
  const caminho = app.isPackaged
    ? join(process.resourcesPath, 'icon.png')
    : join(__dirname, '../../build/icon.png')
  const img = nativeImage.createFromPath(caminho)
  return img.isEmpty() ? img : img.resize({ width: 32, height: 32 })
}

function rotulo(): string {
  if (!estado.on) return 'Rádio desligada'
  if (!estado.title) return 'Rádio ligada · fila vazia'
  return `${estado.paused ? '❚❚' : '♪'} ${estado.title}`
}

function construirMenu(window: BrowserWindow): Menu {
  const comando = (acao: 'play' | 'pause' | 'next'): void => {
    if (!window.isDestroyed()) window.webContents.send('tray:radio-command', acao)
  }

  return Menu.buildFromTemplate([
    { label: rotulo().slice(0, 64), enabled: false },
    { type: 'separator' },
    {
      label: estado.paused ? 'Tocar' : 'Pausar',
      enabled: estado.on && estado.canControl && estado.title !== null,
      click: () => comando(estado.paused ? 'play' : 'pause')
    },
    {
      label: 'Próxima',
      enabled: estado.on && estado.canControl && estado.title !== null,
      click: () => comando('next')
    },
    { type: 'separator' },
    { label: 'Mostrar o Mirante', click: () => mostrar(window) },
    {
      label: 'Sair do Mirante',
      click: () => {
        saindo = true
        app.quit()
      }
    }
  ])
}

function mostrar(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

export function registerTray(window: BrowserWindow): void {
  if (tray) return

  const img = icone()
  if (img.isEmpty()) {
    // Sem icone o Windows desenha um quadrado vazio que ninguem reconhece.
    // Melhor nao ter bandeja do que ter uma que parece um defeito.
    log('tray', 'icone nao encontrado, seguindo sem bandeja')
    return
  }

  tray = new Tray(img)
  tray.setToolTip('Mirante')
  tray.setContextMenu(construirMenu(window))
  tray.on('click', () => {
    if (window.isVisible() && !window.isMinimized()) window.hide()
    else mostrar(window)
  })

  // O X guarda, nao fecha. A sala tem o proprio botao de sair, e a radio nao
  // pode parar porque alguem quis a tela de volta.
  window.on('close', (event) => {
    if (saindo || window.isDestroyed()) return
    event.preventDefault()
    window.hide()
    if (!avisou) {
      avisou = true
      tray?.displayBalloon({
        title: 'O Mirante continua aqui',
        content: 'A sala e a rádio seguem. Clique no ícone para voltar.'
      })
    }
  })

  app.on('before-quit', () => {
    saindo = true
  })
}

/** O renderer conta o que a radio esta fazendo; a bandeja repete. */
export function updateTrayRadio(window: BrowserWindow, agora: Agora): void {
  estado = agora
  if (!tray) return
  tray.setToolTip(estado.on ? `Mirante — ${rotulo()}` : 'Mirante')
  tray.setContextMenu(construirMenu(window))
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
}
