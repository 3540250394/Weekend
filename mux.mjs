// One instance per run. Only explicit segment boundaries notify peers.
export class Mux {
  blocks = new Map()
  constructor(render, segment = () => {}, store) {
    this.store=store
    this.render = render
    this.segment = segment
  }
  open(actor, signal) {
    if (this.blocks.has(actor)) throw Error('duplicate lane')
    const block = {actor, text:'', done:false}
    this.blocks.set(actor, block)
    const sink=this.store?.open()
    if(sink)signal.addEventListener('abort',()=>sink.cancel(),{once:true})
    let pending = ''
    const write = (delta, boundary=false) => {
      if (signal.aborted || block.done) return false
      if(sink)sink.append(delta)
      else block.text += delta
      pending = (pending+delta).slice(-32768)
      this.render(actor, delta)
      if (boundary && pending) {
        const part = pending
        pending = ''
        this.segment(actor, part)
      }
      return true
    }
    return {write, finish:commit=>{
      if (signal.aborted || block.done) return false
      block.done = true
      commit(sink?sink.finish():block.text)
      return true
    }}
  }
}
