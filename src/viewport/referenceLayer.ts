import { OrthographicCamera, Vector3, type Camera } from 'three'

export type ReferenceView = 'front' | 'side' | 'rear'
export type Point = { x: number; y: number }
export type Placement = Point & { scale: number; angle: number }
export type Plane = Point & { view: ReferenceView; pixels: number; width: number; height: number }

// Work in the plane's screen-right and screen-down axes, with world origin
// as the fixed anchor. This also handles named cameras with shifted lenses.
export function referencePlane(camera: Camera, width: number, height: number): Plane | null {
  if (!(camera instanceof OrthographicCamera) || width <= 0 || height <= 0) return null
  camera.updateMatrixWorld()
  const forward = camera.getWorldDirection(new Vector3())
  const up = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
  if (up.y < 1 - 1e-10) return null
  const view = forward.z < -1 + 1e-10 ? 'front' : forward.z > 1 - 1e-10 ? 'rear'
    : forward.x < -1 + 1e-10 ? 'side' : null
  if (!view) return null
  const origin = new Vector3().project(camera)
  return { view, width, height, x: (1 + origin.x) * width / 2, y: (1 - origin.y) * height / 2,
    pixels: height * camera.zoom / (camera.top - camera.bottom) }
}

export function planePoint(p: Plane, screen: Point): Point {
  return { x: (screen.x - p.x) / p.pixels, y: (screen.y - p.y) / p.pixels }
}

export function fitReference(p: Plane, width: number, height: number): Placement {
  const scale = .85 * Math.min(p.width / width, p.height / height) / p.pixels
  return { ...planePoint(p, { x: (p.width - width * scale * p.pixels) / 2,
    y: (p.height - height * scale * p.pixels) / 2 }), scale, angle: 0 }
}

// The first two clicks are on the placed artwork. Apply the similarity
// between the two pairs to the existing transform, preserving aspect ratio.
export function alignReference(old: Placement, a: Point, b: Point, c: Point, d: Point): Placement {
  const source = Math.hypot(b.x - a.x, b.y - a.y)
  const target = Math.hypot(d.x - c.x, d.y - c.y)
  if (Math.min(source, target) < 1e-8) throw new Error('Choose distinct landmarks for each pair.')
  const ratio = target / source
  const angle = Math.atan2(d.y - c.y, d.x - c.x) - Math.atan2(b.y - a.y, b.x - a.x)
  const cos = ratio * Math.cos(angle), sin = ratio * Math.sin(angle)
  return { x: c.x + cos * (old.x - a.x) - sin * (old.y - a.y),
    y: c.y + sin * (old.x - a.x) + cos * (old.y - a.y),
    angle: old.angle + angle, scale: old.scale * ratio }
}

export async function loadReference(file: File) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) ||
      !file.size || file.size > 16 * 1024 * 1024) {
    throw new Error('Choose a PNG, JPEG or WebP up to 16 MiB.')
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height || width > 8192 || height > 8192 || width * height > 16_777_216)
      throw new Error('Use an image up to 8192 px per side and 16 megapixels.')
    return { url, width, height }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}
