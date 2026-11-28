# Spring Boot API

Run `sh dev.sh` to serve the API. Edit `src/main/java/example/GreetingController.java` to change `GET /`. The development server rebuilds the application after edits and serves port 3000. Set `PORT` to choose a different port.

Run `sh mvnw test` for the HTTP tests. Run `sh mvnw package` to build the executable JAR, then `java -jar target/server.jar` to serve it. The Maven wrapper verifies the pinned distribution before use.
