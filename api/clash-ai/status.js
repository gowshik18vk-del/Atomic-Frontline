import { handleClashAiStatus } from '../_lib/clashAi.js';

export default async function handler(req, res) {
  return handleClashAiStatus(req, res);
}
