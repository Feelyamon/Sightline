using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.Threading;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage.Streams;

class Scoreboard {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out int pid);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter,int type,IntPtr software,uint flags,IntPtr levels,uint count,uint sdk,out IntPtr device,out int selected,out IntPtr context);
  [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi,out IntPtr result);
  [ComImport,Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface CaptureFactory {
    IntPtr CreateForWindow(IntPtr hwnd,ref Guid iid);
  }
  static IDirect3DDevice Device(){
    IntPtr d,ctx,q=IntPtr.Zero,r=IntPtr.Zero; int level;
    Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero,1,IntPtr.Zero,32,IntPtr.Zero,0,7,out d,out level,out ctx));
    try {
      Guid id=new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
      Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d,ref id,out q));
      Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(q,out r));
      return (IDirect3DDevice)Marshal.GetObjectForIUnknown(r);
    } finally {foreach(IntPtr ptr in new[]{d,ctx,q,r}) if(ptr!=IntPtr.Zero) Marshal.Release(ptr);}
  }
  static bool Game(IntPtr hwnd){
    int pid;
    if(hwnd==IntPtr.Zero || GetForegroundWindow()!=hwnd || GetWindowThreadProcessId(hwnd,out pid)==0) return false;
    using(var p=Process.GetProcessById(pid))
      return p.ProcessName=="aces" && p.MainWindowHandle==hwnd && p.MainWindowTitle.StartsWith("War Thunder",StringComparison.Ordinal);
  }
  static SoftwareBitmap Grab(IntPtr hwnd){
    var factory=(CaptureFactory)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
    Guid id=new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
    var ptr=factory.CreateForWindow(hwnd,ref id);
    GraphicsCaptureItem item;
    try{item=(GraphicsCaptureItem)Marshal.GetObjectForIUnknown(ptr);} finally{Marshal.Release(ptr);}
    if(item.Size.Width<1919 || item.Size.Width>1920 || item.Size.Height<1079 || item.Size.Height>1080) {
      Console.WriteLine("size");return null;
    }
    using(var device=Device())
    using(var pool=Direct3D11CaptureFramePool.CreateFreeThreaded(device,DirectXPixelFormat.B8G8R8A8UIntNormalized,2,item.Size))
    using(var session=pool.CreateCaptureSession(item)){
      if(!Game(hwnd))return null;
      session.StartCapture();
      for(int i=0;i<30;i++){
        Thread.Sleep(15);
        using(var frame=pool.TryGetNextFrame()){
          if(frame!=null && GetForegroundWindow()==hwnd)
            return SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface).AsTask().GetAwaiter().GetResult();
        }
      }
    }
    return null;
  }

  static OcrEngine engine, russian;
  static bool HasHeader(byte[] b,int w){
    int[] icons={50,105,160,215,270,367,1413,1548,1627,1704,1781,1859};
    for(int y=200;y<530;y++){
      int count=0;
      foreach(int x in icons){
        int i=4*(y*w+x);
        if(b[i]>120 && b[i+1]>120 && b[i+2]>120) count++;
      }
      if(count>=10)return true;
    }
    return false;
  }
  static void Read(SoftwareBitmap bitmap){
    if(bitmap==null)return;
    int w=bitmap.PixelWidth,h=bitmap.PixelHeight;
    if(w<1919 || w>1920 || h<1079 || h>1080)return;
    var bytes=new byte[w*h*4];
    bitmap.CopyToBuffer(bytes.AsBuffer());
    if(!HasHeader(bytes,w)){Console.WriteLine("miss");return;}
    // Only header marks, vehicle and name columns, in memory.
    byte[] plane=new byte[w*840];
    for(int y=200;y<1040;y++){
      int start=y<540?0:430, end=y<540?w:1287;
      for(int x=start;x<end;x++){
        int i=(y*w+x)*4;
        plane[(y-200)*w+x]=Math.Max(bytes[i],Math.Max(bytes[i+1],bytes[i+2]));
      }
    }
    // Keep a separate gold marker for the local player's highlighted row.
    var gold=new byte[h];
    for(int y=210;y<1040;y++)
      for(int x=633;x<931;x++){
        int i=4*(y*w+x);
        if(bytes[i+2]>155 && bytes[i+1]>105 && bytes[i]<75 && gold[y]<255)gold[y]++;
      }
    Console.WriteLine("frame "+w+" "+Convert.ToBase64String(plane)+" "+Convert.ToBase64String(gold));
    string request=Console.ReadLine();
    if(String.IsNullOrEmpty(request))return;
    if(engine==null)engine=OcrEngine.TryCreateFromLanguage(new Windows.Globalization.Language("en-US")) ?? OcrEngine.TryCreateFromUserProfileLanguages();
    if(russian==null)russian=OcrEngine.TryCreateFromLanguage(new Windows.Globalization.Language("ru-RU"));
    // Only selected name and allied vehicle cells reach Windows OCR. No chat, desktop or other apps.
    var band=new byte[w*h*4];
    foreach(var part in request.Split(',')){
      int pos=int.Parse(part),x=pos%w,y=pos/w;
      if((x!=430 && x!=633 && x!=989)||y<210||y>=h-13)throw new ArgumentException();
      for(int j=y-9;j<=y+13;j++){
        if(x!=430) Array.Copy(bytes,(j*w+x)*4,band,(j*w+x)*4,308*4);
        else for(int col=0;col<172;col++){
          int i=(j*w+x+col)*4;
          int light=Math.Max(bytes[i],Math.Max(bytes[i+1],bytes[i+2]));
          band[i]=band[i+1]=band[i+2]=(byte)Math.Max(0,Math.Min(255,(light-65)*2));
        }
      }
    }
    using(var crop=SoftwareBitmap.CreateCopyFromBuffer(band.AsBuffer(),BitmapPixelFormat.Bgra8,w,h,BitmapAlphaMode.Ignore)){
      foreach(var reader in new[]{engine,russian}){
        if(reader==null)continue;
        var result=reader.RecognizeAsync(crop).AsTask().GetAwaiter().GetResult();
        foreach(var line in result.Lines)foreach(var word in line.Words){
          var b=word.BoundingRect;
          Console.WriteLine((reader==russian?"ru ":"word ")+(int)b.X+" "+(int)b.Y+" "+(int)b.Width+" "+(int)b.Height+" "+Convert.ToBase64String(Encoding.UTF8.GetBytes(word.Text)));
        }
      }
    }
    // A second pass on enlarged name cells only, never on a whole screen.
    if(russian!=null && Array.Exists(request.Split(','),part=>int.Parse(part)%w!=430)){
      var positions=Array.ConvertAll(request.Split(','),int.Parse);
      const int width=640,step=56;
      int height=positions.Length*step;
      var names=new byte[width*height];
      for(int k=0;k<positions.Length;k++){
        int pos=positions[k];
        if(pos%w==430)continue;
        for(int dy=-10;dy<=10;dy++)for(int dx=0;dx<298;dx++){
          int src=4*(pos+dy*w+dx);
          int light=Math.Max(bytes[src],Math.Max(bytes[src+1],bytes[src+2]));
          byte ink=(byte)Math.Max(0,Math.Min(255,(light-65)*2));
          int dst=(k*step+28+dy*2)*width+20+dx*2;
          names[dst]=names[dst+1]=names[dst+width]=names[dst+width+1]=ink;
        }
      }
      using(var crop=SoftwareBitmap.CreateCopyFromBuffer(names.AsBuffer(),BitmapPixelFormat.Gray8,width,height,BitmapAlphaMode.Ignore)){
        var result=russian.RecognizeAsync(crop).AsTask().GetAwaiter().GetResult();
        foreach(var line in result.Lines)foreach(var word in line.Words){
          var b=word.BoundingRect;
          int k=(int)((b.Y+b.Height/2)/step);
          if(k>=positions.Length || positions[k]%w==430 || b.Height>step)continue;
          int x=positions[k]%w+Math.Max(0,(int)b.X/2-10);
          int y=positions[k]/w+((int)b.Y-k*step-28)/2;
          Console.WriteLine("zoom "+x+" "+y+" "+(int)Math.Ceiling(b.Width/2)+" "+(int)Math.Ceiling(b.Height/2)+" "+Convert.ToBase64String(Encoding.UTF8.GetBytes(word.Text)));
        }
      }
    }
    Console.WriteLine("done");
  }
  [MTAThread] static void Main(string[] args){
    SetProcessDPIAware();
    if(args.Length>0 && args[0]=="--fixture"){
      for(int i=1;i<args.Length;i++){
        var file=Windows.Storage.StorageFile.GetFileFromPathAsync(args[i]).AsTask().Result;
        using(var stream=file.OpenReadAsync().AsTask().Result)
        using(var bitmap=BitmapDecoder.CreateAsync(stream).AsTask().Result.GetSoftwareBitmapAsync(BitmapPixelFormat.Bgra8,BitmapAlphaMode.Ignore).AsTask().Result)
          Read(bitmap);
      }
      return;
    }
    if(args.Length!=1)return;
    var parent=Process.GetProcessById(int.Parse(args[0]));
    var guard=new Thread(delegate(){ parent.WaitForExit(); Environment.Exit(0); });
    guard.IsBackground=true;
    guard.Start();
    if(!GraphicsCaptureSession.IsSupported()){Console.WriteLine("unavailable");return;}
    using(var probe=Device()){}
    var interop=(CaptureFactory)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
    Console.WriteLine("ready");
    bool down=false;
    var clock=Stopwatch.StartNew();
    long last=-3000;
    while(true){
      Thread.Sleep(60);
      bool tab=GetAsyncKeyState(9)<0;
      bool edge=tab&&!down;
      down=tab;
      if(!edge || clock.ElapsedMilliseconds-last<2500 || GetAsyncKeyState(18)<0)continue;
      try{
        var hwnd=GetForegroundWindow();
        if(!Game(hwnd))continue;
        Thread.Sleep(160);
        if(GetAsyncKeyState(9)>=0 || !Game(hwnd))continue;
        last=clock.ElapsedMilliseconds;
        using(var bitmap=Grab(hwnd)) Read(bitmap);
      }catch(Exception){Console.WriteLine("failed");}
    }
  }
}
