import express from 'express';
import cors from 'cors';
import http from "http";

import { useRouter, useSocket } from './app/routes/index';
import { initSocket } from './app/services/socket';

import { jobs } from './app/jobs';
import { workers } from './app/jobs/workers';

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use('/', useRouter);
app.get('/health', (req, res) => res.status(200).send('ok'));

const server = http.createServer(app);
const io = initSocket(server);

useSocket(io);

server.listen(PORT, () => {
  console.log(`[SERVER] => Running on port ${PORT}`);
  console.log(`[DEV] => ${process.env.DEV?.toLowerCase() === 'true' ? '✅' : '❌'}`);
});


jobs();
workers();