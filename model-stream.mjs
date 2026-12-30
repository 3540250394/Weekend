// NDJSON: a final newline is optional, an explicit completion frame is not.
export async function consume(body, checkpoint, publish, signal, sink) {
  let pending = '', text = ''
  async function frame(line) {
    if (!line.trim()) return false
    const item = JSON.parse(line)
    if (item.error) throw Error(item.error)
    await checkpoint()
    signal.throwIfAborted()
    if (item.response) {
      if(sink)sink.append(item.response)
      else text += item.response
      publish(item.response)
    }
    return item.done === true
  }
  try{
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split('\n')
    pending = lines.pop()
    for (const line of lines) if (await frame(line)) return sink?sink.finish():text
    if (pending.length > 1048576) throw Error('未分行数据过长')
  }
  if (await frame(pending)) return sink?sink.finish():text
  throw Error('流中断，未确认完成')
  }catch(e){
    if(signal.aborted)sink?.cancel()
    if(sink && !signal.aborted && e instanceof Error)e.message+=' · '+sink.finish(true)
    throw e
  }
}
