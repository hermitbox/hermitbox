# MongoDB inventory

The operator's self-hosted node runs its pinned upstream MongoDB Community image. This project keeps the database under `.hermitbox/mongodb/data` inside each sandbox. MongoDB accepts connections on its private Unix socket.

Run `mongosh --nodb --norc --quiet --file start.js` to start the project. Edit the filter, projection or sort in `query.json` and refresh the JSON preview. Each request reads up to 100 inventory documents. To change the data, run `mongosh 'mongodb://%2Fdata%2F.hermitbox%2Fmongodb%2Fdb.sock/hermitbox?directConnection=true'` while the preview is running.

Run `sh test.sh` to test a fresh database, edit records and restart it. The test uses its own data directory.
