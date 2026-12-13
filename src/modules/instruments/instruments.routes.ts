import { Router } from 'express';
import * as controller from './instruments.controller.js';

export const instrumentsRouter = Router();

instrumentsRouter.get('/', controller.list);
instrumentsRouter.get('/:symbol', controller.getOne);
