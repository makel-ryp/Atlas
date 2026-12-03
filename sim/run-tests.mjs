// `npm test` in sim/. It runs its stages every time it is started, by whatever path (a link, a junction, a mapped drive, another
// case of the drive letter) and is never imported: the stages and their runner are in run-stages.mjs.
import { realStages, runStages } from './run-stages.mjs';

process.exit((await runStages(realStages())).code);
