import tkinter as tk
from tkinter import ttk, filedialog, messagebox
from PIL import ImageTk
w=tk.Tk();w.title('象 · 本地工作台');w.geometry('920x660')
bar=ttk.Frame(w,padding=10);bar.pack(fill='x');form=ttk.Frame(w,padding=10);form.pack(fill='x')
status=tk.StringVar();ttk.Label(w,textvariable=status,padding=8).pack(side='bottom',fill='x')
view=tk.Text(w,font=('Microsoft YaHei',12),wrap='none');view.pack(fill='both',expand=True,padx=12)
book=tk.StringVar();kind=tk.StringVar(value='乘法表');current='';version=parent=0

def safe(fn):
    def call(*_):
        try:fn()
        except Exception as e:messagebox.showerror('未完成',str(e))
    return call

def button(panel,title,fn):ttk.Button(panel,text=title,command=safe(fn)).pack(side='left',padx=2)
def show(result):
    view.configure(state='normal');view.delete('1.0','end');view.photos=[]
    if mode=='图片':
        for a,b in zip(data['原图'],result):
            for x in (a,b):
                im=Image.open(io.BytesIO(base64.b64decode(x)));im.thumbnail((360,190));photo=ImageTk.PhotoImage(im);view.photos.append(photo);view.image_create('end',image=photo,padx=8)
            view.insert('end','\n')
    else:
        if mode=='乘法表':rows=['  '.join(f'{j}×{i}={x}' for j,x in enumerate(row,1)) for i,row in enumerate(result,1)]
        elif mode=='人物':rows=result
        else:rows=[f'{k}：{v}' for k,v in result.items()]
        view.insert('end','\n'.join(rows))
    view.configure(state='disabled')

def preview():
    for k,v in fields.items():
        x=v.get()
        if k in ('上限','亮度百分比'):x=int(x)
        elif k=='事件':x=x.split('；')
        elif k=='人物':x=dict(t.split('=',1) for t in x.split('；'))
        elif k.startswith('条件:'):data['条件'][k[3:]]=x;continue
        data[k]=x
    show(compute(mode,data));status.set(f'{current} · {mode} · 基于第 {parent} 版预览，点保存才写入')

def images():
    files=filedialog.askopenfilenames(filetypes=[('图片','*.jpg *.png *.webp *.jpeg')]);
    if files:
        if len(files)>20:raise ValueError('最多20张')
        pics=[]
        for f in files:
            with Image.open(f) as im:
                if im.width*im.height>16000000:raise ValueError('图片过大')
                pics.append(png(im.convert('RGBA')))
        data['原图']=pics;preview()

def build(k,c):
    global data,mode,fields
    mode=k;data=c;fields={};kind.set(k)
    for x in form.winfo_children():x.destroy()
    for field,value in c.items():
        if field=='原图':button(form,'选图（预览左原右改）',images);continue
        items=[('条件:'+x,y) for x,y in value.items()] if field=='条件' else [(field,value)]
        for key,y in items:
            row=ttk.Frame(form);row.pack(side='top',fill='x');ttk.Label(row,text=key,width=16).pack(side='left')
            if isinstance(y,list):y='；'.join(y)
            if isinstance(y,dict):y='；'.join(f'{a}={b}' for a,b in y.items())
            v=fields[key]=tk.StringVar(value=y);opts={'形状':['三角','方阵'],'实现':['循环','推导']}.get(key,['是','否','未知'] if key.startswith('条件:') else None)
            e=ttk.Combobox(row,textvariable=v,values=opts,state='readonly') if opts else ttk.Entry(row,textvariable=v);e.pack(side='left',fill='x',expand=True);e.bind('<Return>',safe(preview));e.bind('<<ComboboxSelected>>',safe(preview))
    preview()

def new():
    global current,version,parent
    current='';book.set('');version=parent=0;build(kind.get(),defaults()[kind.get()])
def load(v=0):
    global current,version,parent
    name=book.get();r=read(name,v);current=name;version=read(name)['version'] if v else r['version'];parent=r['version'];build(r['kind'],r['data']);status.set(f'{name} · 第 {parent} 版 / 共 {version} 版')
def store():
    global current,version,parent
    preview();name=book.get().strip();same=name==current;r=save(name,mode,data,version if same else 0,parent if same else None);current=name;version=parent=r['version'];book.set(name);names['values']=[p.stem for p in HOME.glob('*.xiang')];status.set(f'{name} · 第 {version} 版已存')
def emit():
    if not current:raise ValueError('请先保存')
    preview()
    if data!=read(current,parent)['data']:raise ValueError('请先保存改动')
    os.startfile(export(current,parent))
select=ttk.Combobox(bar,textvariable=kind,values=list(defaults()),width=9,state='readonly');select.pack(side='left');select.bind('<<ComboboxSelected>>',safe(new));button(bar,'新样本',new);names=ttk.Combobox(bar,textvariable=book,width=16,values=[p.stem for p in HOME.glob('*.xiang')]);names.pack(side='left');button(bar,'打开',load);button(bar,'上一版',lambda:load(max(1,parent-1)));button(bar,'预览',preview);button(bar,'保存新版本',store);button(bar,'导出',emit)
new()
if os.getenv('XIANG_SMOKE')=='1':
    for k in defaults():kind.set(k);new();w.update()
    w.destroy()
else:w.mainloop()
