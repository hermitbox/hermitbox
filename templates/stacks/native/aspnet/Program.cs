// SPDX-License-Identifier: Apache-2.0
using System.Text.Json;

static object Message() => new { message = "Ready to edit" };
if (args.Contains("--test"))
{
    using var body = JsonDocument.Parse(JsonSerializer.Serialize(Message()));
    return body.RootElement.GetProperty("message").GetString() == "Ready to edit" ? 0 : 1;
}

var builder = WebApplication.CreateSlimBuilder(args);
var app = builder.Build();
app.MapGet("/", () => Results.Json(Message()));
var port = int.Parse(Environment.GetEnvironmentVariable("PORT") ?? "3000");
await app.RunAsync($"http://127.0.0.1:{port}");
return 0;
