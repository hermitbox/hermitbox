// SPDX-License-Identifier: Apache-2.0
package example;

import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class GreetingController {
    @GetMapping("/")
    public Map<String, String> greeting() {
        return Map.of("message", "Welcome to hermitbox");
    }
}
