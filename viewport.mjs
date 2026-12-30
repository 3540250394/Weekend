// A bounded window per channel. Freeze reading by line identity, not distance from bottom.
export class Viewport {
  #rows=[]; #next=0; #anchor=null; #unread=new Set()
  constructor(height=12,limit=2000){
    if(!Number.isSafeInteger(limit)||limit<1)throw RangeError('limit')
    this.limit=limit; this.resize(height)
  }
  resize(height){
    if(!Number.isSafeInteger(height)||height<1)throw RangeError('height')
    this.height=height
  }
  append(text,messageId){
    for(const line of text.split('\n'))this.#rows.push({id:this.#next++,line})
    if(this.#rows.length>this.limit)this.#rows.splice(0,this.#rows.length-this.limit)
    if(this.#anchor!==null){
      this.#unread.add(messageId??this.#next)
      if(this.#unread.size>this.limit)this.#unread.delete(this.#unread.values().next().value)
    }
  }
  get offset(){return this.#anchor===null?Math.max(0,this.#rows.length-this.height):Math.max(0,this.#anchor-this.#rows[0].id)}
  scroll(delta){
    if(!this.#rows.length||!delta)return
    const n=Math.max(0,this.offset+delta)
    if(delta>0&&n+this.height>=this.#rows.length)return this.end()
    this.#anchor=this.#rows[n].id
  }
  end(){this.#anchor=null;this.#unread.clear()}
  view(){return {following:this.#anchor===null,unread:this.#unread.size,evicted:this.#anchor!==null&&this.#anchor<this.#rows[0].id,lines:this.#rows.slice(this.offset,this.offset+this.height).map(x=>x.line)}}
}
