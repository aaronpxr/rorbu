import type { CompanionEvent } from '@shared/companion'

/** Fans the one event stream out to whoever is listening (store, chat runs, notifications). */
export class EventBus {
  private listeners = new Set<(event: CompanionEvent) => void>()

  subscribe(listener: (event: CompanionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  emit(event: CompanionEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (e) {
        // One broken listener must not starve the others of the stream.
        console.warn('companion listener failed', e)
      }
    }
  }
}
