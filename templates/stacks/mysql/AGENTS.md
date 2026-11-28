# MySQL inventory

Edit `query.sql` and refresh the JSON preview to see the new query result. The preview reads up to 100 rows per request in a read-only transaction. The sample inventory and subsequent writes live in this sandbox under `.hermitbox/mysql/data`.

Start the database and preview with `.venv/bin/python serve.py`. To modify records while it runs, use `mysql --no-defaults --protocol=SOCKET --socket=.hermitbox/mysql/server.sock -uroot hermitbox`. MySQL accepts local socket connections only.

Run `.venv/bin/python -m unittest test_project` for native initialization, query and restart tests in a temporary database. Run `.venv/bin/python -m compileall -q database.py serve.py` to build-check the starter.
