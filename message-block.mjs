export class MessageBlock {
  text='';state='live'
  constructor(id,actor){this.id=id;this.actor=actor}
  append(part){if(this.state!=='live')return false;this.text+=part;return true}
  finish(){this.state='done';Object.freeze(this)}
  quote(){return `「${this.actor} #${this.id}：${this.text.slice(-160)}」 `}
}
