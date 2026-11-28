// SPDX-License-Identifier: Apache-2.0
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

static string Message() => JsonSerializer.Serialize(new { message = "Ready to edit" });
if (args.Contains("--test"))
{
    using var body = JsonDocument.Parse(Message());
    return body.RootElement.GetProperty("message").GetString() == "Ready to edit" ? 0 : 1;
}

// A loopback socket answers whatever host name the preview is reached by. HttpListener matches
// the Host header against its prefix and answers 404 to every other name.
var port = int.Parse(Environment.GetEnvironmentVariable("PORT") ?? "3000");
var server = new TcpListener(IPAddress.Loopback, port);
server.Start();
while (true)
{
    var client = await server.AcceptTcpClientAsync();
    _ = Task.Run(() => Answer(client));
}

static async Task Answer(TcpClient client)
{
    using (client)
    {
        var stream = client.GetStream();
        using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
        var request = (await reader.ReadLineAsync())?.Split(' ') ?? [];
        while (!string.IsNullOrEmpty(await reader.ReadLineAsync())) { }
        var found = request.Length == 3 && request[0] == "GET" && request[1].Split('?')[0] == "/";
        var body = found ? Encoding.UTF8.GetBytes(Message()) : [];
        var status = found ? "200 OK\r\nContent-Type: application/json" : "404 Not Found";
        var head = $"HTTP/1.1 {status}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n";
        await stream.WriteAsync(Encoding.ASCII.GetBytes(head));
        await stream.WriteAsync(body);
    }
}
