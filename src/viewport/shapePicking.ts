/**
 * Resolve the nearest rendered surface under a Shape-mode ray.
 *
 * Three.js returns intersections ordered from nearest to farthest, including
 * across separate part objects. Reading the first hit that maps back to a
 * document face makes a closer surface win over any face behind it.
 */

import type * as THREE from 'three'
import { readPartHit, type DerivedPartGeometry } from './meshGeometry'

export interface ShapeFaceHit {
  partId: string
  faceId: string
}

export function pickShapeFaceFromIntersections(
  intersections: readonly THREE.Intersection[],
  getDerived: (partId: string) => DerivedPartGeometry | undefined,
): ShapeFaceHit | null {
  for (const intersection of intersections) {
    const partId = intersection.object.userData.partId
    if (typeof partId !== 'string') {
      continue
    }

    const derived = getDerived(partId)
    if (derived === undefined) {
      continue
    }

    const read = readPartHit(intersection, derived)
    if (read !== null) {
      return { partId, faceId: read.faceId }
    }
  }

  return null
}
