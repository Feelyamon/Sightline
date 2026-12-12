# Windows PowerShell 5.1. Offline prototype, only reads a named local image.
# No screen capture, key listeners, network calls or game integration.
param([Parameter(Mandatory=$true)][string]$ImagePath,[string]$Language='en-US')
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
if ($ImagePath -notmatch '^[A-Za-z]:[\\/].+\.(png|jpe?g)$') { throw 'Local PNG or JPEG required' }
$file=Get-Item -LiteralPath $ImagePath
if ($file.Length -gt 16777216 -or $file.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Unsupported image' }
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Storage.Streams.IRandomAccessStreamWithContentType,Windows.Storage.Streams,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime]
$method=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1' } | Select-Object -First 1
function Wait-ImageOperation($Operation,[type]$ResultType) {
  $task=$method.MakeGenericMethod($ResultType).Invoke($null,@($Operation))
  $task.GetAwaiter().GetResult()
}
$lang=[Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Where-Object LanguageTag -eq $Language | Select-Object -First 1
if (!$lang) { throw "Windows OCR language unavailable: $Language" }
$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
$source=Wait-ImageOperation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($file.FullName)) ([Windows.Storage.StorageFile])
$stream=Wait-ImageOperation ($source.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
try {
  $decoder=Wait-ImageOperation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  if ([Math]::Max($decoder.PixelWidth,$decoder.PixelHeight) -gt [Windows.Media.Ocr.OcrEngine]::MaxImageDimension) { throw 'Image too large' }
  $bitmap=Wait-ImageOperation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try {
    $result=Wait-ImageOperation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $words=foreach ($line in $result.Lines) {
      foreach ($word in $line.Words) {
        $box=$word.BoundingRect
        [pscustomobject]@{text=$word.Text;x=$box.X;y=$box.Y;width=$box.Width;height=$box.Height}
      }
    }
    ConvertTo-Json -InputObject @($words) -Compress
  } finally { $bitmap.Dispose() }
} finally { $stream.Dispose() }
