/**
 * Compatibility shim: the Paint control is the generic external-texture
 * panel. Aseprite is one client of protocol v1, so new code should import
 * from './ExternalTexturePanel'.
 */
export { default } from './ExternalTexturePanel'
export {
  asepriteStatusLabel,
  asepriteTargetHint,
  externalTextureStatusLabel,
  externalTextureTargetHint,
  type ExternalTexturePanelProps,
} from './ExternalTexturePanel'
