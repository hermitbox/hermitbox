// SPDX-License-Identifier: Apache-2.0
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public class ProjectTest {
    public static void main(String[] args) throws Exception {
        var server = Main.serve(0);
        try (var client = HttpClient.newHttpClient()) {
            var url = URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/");
            var root = client.send(HttpRequest.newBuilder(url).build(), HttpResponse.BodyHandlers.ofString());
            if (root.statusCode() != 200 || !root.body().equals("{\"message\":\"Ready to edit\"}"))
                throw new AssertionError("Unexpected root response");
            var missing = client.send(HttpRequest.newBuilder(url.resolve("other")).build(), HttpResponse.BodyHandlers.discarding());
            if (missing.statusCode() != 404) throw new AssertionError("Missing-route status");
        } finally {
            server.stop(0);
        }
    }
}
