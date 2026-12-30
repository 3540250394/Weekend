export class StreamSession {
  controller = new AbortController()
  signal = this.controller.signal
  paused = false
  done = false
  constructor(parent, name) {
    this.name = name
    this.signal = AbortSignal.any([parent, this.signal])
  }
  control(cmd) {
    if (this.done || this.signal.aborted) return false
    if (cmd === '/stop') this.controller.abort()
    else this.paused = cmd === '/pause'
    return true
  }
}
