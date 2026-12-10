/**
 * Identity for one continuous viewport pointer gesture.
 *
 * A pointer release or Escape can arrive after the project was replaced, when
 * a new gesture may already be in progress. Callbacks therefore present the
 * token returned by {@link ViewportGesture.begin}; only the originating token
 * may preview, commit or cancel that gesture.
 */
export class ViewportGesture {
  private nextId = 1
  private activeId: number | null = null

  /** Start a gesture and return the token every callback must present. */
  begin(): number {
    const id = this.nextId
    this.nextId += 1
    this.activeId = id
    return id
  }

  /** Whether `id` still owns the gesture currently in progress. */
  isCurrent(id: number | null | undefined): boolean {
    return id !== null && id !== undefined && this.activeId === id
  }

  /**
   * End the gesture when `id` originated it. Returns false for a late callback
   * from an earlier, cancelled or tokenless gesture, leaving the current
   * gesture untouched.
   */
  end(id: number | null | undefined): boolean {
    if (id === null || id === undefined || this.activeId !== id) {
      return false
    }
    this.activeId = null
    return true
  }

  /** Invalidate the gesture so its late callbacks are ignored. */
  cancel(): void {
    this.activeId = null
  }
}
