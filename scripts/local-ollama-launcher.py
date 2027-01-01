"""Start a local-only Ollama instance. No system-wide configuration changes."""
import os,sys,subprocess as sp,socket,time,tempfile
from pathlib import Path
import hashlib

def main():
 root=Path(__file__).resolve().parent.parent
 path=Path(os.environ.get('WK_GGUF','')).expanduser()
 if not path.is_file():
  found=list((Path.home()/'.lmstudio/models').glob('*/*/*.gguf'))
  if len(found)!=1:sys.exit('请设置 WK_GGUF 为本地模型文件路径')
  path=found[0]
 path=path.resolve()
 cache=Path.home()/'.weekend'/'ollama';cache.mkdir(parents=True,exist_ok=True)
 # 本地 Ollama 上下文窗口与 provider.mjs / context.mjs 默认 16384 对齐，避免 Modelfile 4096 截断长上下文
 num_ctx=int(os.environ.get('WK_WINDOW_TOKENS') or os.environ.get('WK_CONTEXT_WINDOW') or '16384')
 tag='wk-'+hashlib.sha256(f'{path}:{path.stat().st_mtime_ns}:{num_ctx}'.encode()).hexdigest()[:12]
 with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 env=dict(os.environ,OLLAMA_HOST=f'127.0.0.1:{port}',OLLAMA_NO_CLOUD='1',OLLAMA_MODELS=str(cache),WK_PORT=str(port),WK_MODEL=tag)
 server=sp.Popen(['ollama','serve'],env=env,stdout=sp.DEVNULL,stderr=sp.DEVNULL)
 try:
  for _ in range(60):
   if server.poll() is not None:sys.exit('Ollama 启动失败')
   try:socket.create_connection(('127.0.0.1',port),.2).close();break
   except OSError:time.sleep(.2)
  else:sys.exit('本地服务启动超时')
  if sp.run(['ollama','show',tag],env=env,stdout=sp.DEVNULL,stderr=sp.DEVNULL).returncode:
   print('首次导入本地模型，缓存位置：',cache,flush=True)
   with tempfile.TemporaryDirectory() as d:
    f=Path(d)/'Modelfile';f.write_text(f'FROM {path.as_posix()}\nPARAMETER num_ctx {num_ctx}\n',encoding='utf8')
    sp.run(['ollama','create',tag,'-f',str(f)],env=env,check=True)
  return sp.call(['node','--disable-warning=ExperimentalWarning',str(root/'src/cli/cli.mjs')],env=env)
 finally:
  if server.poll() is None:server.terminate();server.wait(10)
if __name__=='__main__':sys.exit(main())
