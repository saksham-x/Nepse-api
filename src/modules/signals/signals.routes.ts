import { Router } from 'express';
import * as controller from './signals.controller.js';

export const signalsRouter = Router();

signalsRouter.get('/:symbol', controller.getSignals);
