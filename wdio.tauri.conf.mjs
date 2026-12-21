import { maintainStorage } from './scripts/storage-hook.mjs'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-300.6', 'wdio')
const SPRITE_EVIDENCE = path.join(
  ROOT,
  'evidence',
  'lowpoly-modler-cv6.5',
  'wdio',
)
const GIF_EVIDENCE = path.join(ROOT, 'evidence', 'lowpoly-modler-mym', 'wdio')
const APP = process.env.LOWPOLY_WDIO_APP
  ? path.resolve(process.env.LOWPOLY_WDIO_APP)
  : path.join(ROOT, 'src-tauri', 'target', 'wdio', 'release', 'lowpoly-modler')
const FIXTURE = path.join(ROOT, 'test', 'desktop', 'fixtures', 'example-project.lowpoly')

mkdirSync(EVIDENCE, { recursive: true })
mkdirSync(SPRITE_EVIDENCE, { recursive: true })
mkdirSync(GIF_EVIDENCE, { recursive: true })

// The test-only native file branch reads these paths. Production builds ignore
// them because the whole branch is behind the `wdio-webdriver` Cargo feature.
process.env.LOWPOLY_WDIO_FILE_MODE ??= 'success'
process.env.LOWPOLY_WDIO_OPEN_PATH ??= FIXTURE
process.env.LOWPOLY_WDIO_SAVE_PATH ??= path.join(EVIDENCE, 'saved-project.lowpoly')
process.env.LOWPOLY_WDIO_GLB_PATH ??= path.join(EVIDENCE, 'exported.glb')
process.env.LOWPOLY_WDIO_SPRITES_PATH ??= path.join(
  SPRITE_EVIDENCE,
  `${process.env.LOWPOLY_WDIO_FILE_MODE}-sprites.png`,
)
process.env.LOWPOLY_WDIO_GIF_PATH ??= path.join(
  GIF_EVIDENCE,
  `${process.env.LOWPOLY_WDIO_FILE_MODE}-export.gif`,
)

export const config = {
  runner: 'local',
  specs: [path.join(ROOT, 'test', 'desktop', 'specs', '*.e2e.mjs')],
  maxInstances: 1,
  capabilities: [
    {
      browserName: 'tauri',
      'tauri:options': {
        application: APP,
      },
    },
  ],
  services: [
    [
      '@wdio/tauri-service',
      {
        appBinaryPath: APP,
        driverProvider: 'embedded',
        embeddedPort: 4445,
        autoInstallTauriDriver: false,
        startTimeout: 120000,
        commandTimeout: 60000,
        logLevel: 'warn',
      },
    ],
  ],
  logLevel: 'warn',
  bail: 0,
  waitforTimeout: 20000,
  connectionRetryTimeout: 120000,
  connectionRetryCount: 1,
  framework: 'mocha',
  mochaOpts: {
    ui: 'bdd',
    // A13 desktop comparison covers three executors across four workloads
    // (two substantial + ridge-512 + small ridge-256 control) plus lifecycle.
    timeout: 360000,
  },
  reporters: ['spec'],
  onComplete: () => {
    if (!process.env.LOWPOLY_WDIO_APP && process.env.MODLER_KEEP_WDIO !== '1') {
      maintainStorage('wdio')
    }
  },
  beforeSession: () => {
    if (!process.env.LOWPOLY_WDIO_FILE_MODE) {
      process.env.LOWPOLY_WDIO_FILE_MODE = 'success'
    }
  },
}

export { APP, EVIDENCE, FIXTURE }
