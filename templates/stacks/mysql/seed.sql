CREATE DATABASE hermitbox;
CREATE TABLE hermitbox.inventory (item VARCHAR(100) PRIMARY KEY, quantity INTEGER NOT NULL);
INSERT INTO hermitbox.inventory VALUES ('apples', 3), ('pears', 5);
