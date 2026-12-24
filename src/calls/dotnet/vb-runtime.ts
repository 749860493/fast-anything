import type { ProbeMode } from '../types.js';

export function vbHelper(mode: ProbeMode) {
  return `Private NotInheritable Class __faCalls
    Public Shared Busy As Integer
    Public Shared ReadOnly Utf8 As New Global.System.Text.UTF8Encoding(False,True)
    Public Shared Sub Append(row As String)
        Dim path As String = Global.System.Environment.GetEnvironmentVariable("FAST_ANYTHING_OUTPUT")
        Dim info As New Global.System.IO.FileInfo(path)
        If If(info.Exists,info.Length,0L) + Utf8.GetByteCount(row) + 1 > ${mode === 'record' ? 8 : 32} * 1024 * 1024 Then Throw New Global.System.FormatException()
        Global.System.IO.File.AppendAllText(path, row & Global.Microsoft.VisualBasic.Constants.vbLf, Utf8)
    End Sub
    Public Shared Function Json(x As Object, input As Boolean) As String
        Using bytes As New Global.System.IO.MemoryStream()
            Using w As New Global.System.Text.Json.Utf8JsonWriter(bytes)
                Encode(w,x,input)
                w.Flush()
                Return Utf8.GetString(bytes.GetBuffer(),0,CInt(bytes.Length))
            End Using
        End Using
    End Function
    Private Shared Sub Encode(w As Global.System.Text.Json.Utf8JsonWriter, x As Object, input As Boolean)
        Dim limit As Integer = If(input,2097152,8388608)
        If x Is Nothing AndAlso Not input Then
            w.WriteNullValue()
        ElseIf TypeOf x Is Integer Then
            w.WriteNumberValue(CInt(x))
        ElseIf TypeOf x Is Long Then
            Dim n As Long = CLng(x)
            If n >= -9007199254740991L AndAlso n <= 9007199254740991L Then
                w.WriteNumberValue(n)
            ElseIf input Then
                Throw New Global.System.FormatException()
            Else
                w.WriteStringValue(n.ToString(Global.System.Globalization.CultureInfo.InvariantCulture))
            End If
        ElseIf TypeOf x Is Boolean Then
            w.WriteBooleanValue(CBool(x))
        ElseIf TypeOf x Is String Then
            Dim s As String = CStr(x)
            If s.Length > limit OrElse Utf8.GetByteCount(s) > limit Then Throw New Global.System.FormatException()
            w.WriteStringValue(s)
        ElseIf TypeOf x Is Global.System.Array Then
            Dim a As Global.System.Array = DirectCast(x,Global.System.Array)
            If a.Length > 300000 Then Throw New Global.System.FormatException()
            w.WriteStartArray()
            For Each item As Object In a
                Encode(w,item,input)
            Next
            w.WriteEndArray()
        Else
            Throw New Global.System.FormatException()
        End If
        If w.BytesCommitted + w.BytesPending > limit Then Throw New Global.System.FormatException()
    End Sub
    ${mode === 'record' ? writer : ''}
End Class`;
}

const writer = `
    Private Shared records As Integer
    Private Shared attempts As Integer
    Public Shared Function Claim() As Boolean
        If records >= 16 OrElse attempts >= 64 OrElse Global.System.Threading.Interlocked.CompareExchange(Busy,1,0) <> 0 Then Return False
        attempts += 1
        Return True
    End Function
    Public Shared Function Capture(args As Object()) As String
        Try
            For i As Integer = 0 To args.Length - 1
                If TypeOf args(i) Is Global.System.Array Then
                    For j As Integer = 0 To i-1
                        If args(i) Is args(j) Then Return Nothing
                    Next
                End If
            Next
            Return Json(args,True)
        Catch ex As Global.System.Exception
            Return Nothing
        End Try
    End Function
    Public Shared Sub Save(before As String, value As Object, after As Object(), ticks As Long)
        If records >= 16 Then Return
        Try
            Dim ns As Long = CLng(ticks * 1000000000.0 / Global.System.Diagnostics.Stopwatch.Frequency)
            Append("{""args"":" & before & ",""value"":" & Json(value,False) & ",""after"":" & Json(after,False) & ",""ns"":" & ns.ToString(Global.System.Globalization.CultureInfo.InvariantCulture) & "}")
            records += 1
        Catch ex As Global.System.Exception
        End Try
    End Sub`;
