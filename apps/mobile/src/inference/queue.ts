/**
 * Turns callbacks (an event stream, a native token callback) into an async
 * iterable. Push never blocks; the consumer drains at its own pace.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiting: ((r: IteratorResult<T>) => void) | null = null
  private failWaiting: ((e: unknown) => void) | null = null
  private ended = false
  private error: unknown = null

  push(item: T): void {
    if (this.ended) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = this.failWaiting = null
      resolve({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = this.failWaiting = null
      resolve({ value: undefined, done: true })
    }
  }

  fail(error: unknown): void {
    if (this.ended) return
    this.error = error ?? new Error('failed')
    this.ended = true
    if (this.failWaiting) {
      const reject = this.failWaiting
      this.waiting = this.failWaiting = null
      reject(this.error)
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false })
        if (this.error) return Promise.reject(this.error)
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiting = resolve
          this.failWaiting = reject
        })
      },
      return: () => {
        this.end()
        this.items = []
        return Promise.resolve({ value: undefined, done: true })
      }
    }
  }
}
