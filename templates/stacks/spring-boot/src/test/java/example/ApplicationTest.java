// SPDX-License-Identifier: Apache-2.0
package example;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import static org.junit.jupiter.api.Assertions.assertEquals;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class ApplicationTest {
    @LocalServerPort
    int port;

    @Test
    void servesTheGreetingAndReportsMissingRoutes() throws Exception {
        try (var client = HttpClient.newHttpClient()) {
            var root = URI.create("http://127.0.0.1:" + port + "/");
            var greeting = client.send(HttpRequest.newBuilder(root).build(), HttpResponse.BodyHandlers.ofString());
            assertEquals(200, greeting.statusCode());
            assertEquals("{\"message\":\"Welcome to hermitbox\"}", greeting.body());
            var missing = client.send(HttpRequest.newBuilder(root.resolve("missing")).build(), HttpResponse.BodyHandlers.discarding());
            assertEquals(404, missing.statusCode());
        }
    }
}
