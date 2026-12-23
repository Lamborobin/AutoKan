require('dotenv').config({ override: true });
const app = require('./app');
const { getDb, orphanStuckBenchmarkRuns } = require('./db');
const { resetInterruptedPlanning } = require('./services/taskFlow');
const { watchPrs } = require('./services/pullRequests');

const PORT = process.env.PORT || 3001;

// Warm up DB connection on startup (triggers schema + seed on first call)
const db = getDb();
// Only here, not inside getDb() itself — see orphanStuckBenchmarkRuns's own
// comment in db/index.js for why this must stay out of the shared getDb() path.
orphanStuckBenchmarkRuns(db);
resetInterruptedPlanning(db);
watchPrs();
app.listen(PORT, () => {
  console.log(`\n🚀 AutoKan server running at http://localhost:${PORT}`);
  console.log(`   API health: http://localhost:${PORT}/api/health\n`);
});
