import { parentPort, workerData } from 'node:worker_threads';
switch (workerData.task.code) {
  case 'exit-zero': process.exit(0); break;
  case 'exit-nonzero': process.exit(7); break;
  case 'throw': throw Error('Test-only secret must not propagate');
  case 'invalid-message': parentPort.postMessage({ arbitrary: true }); break;
  case 'result-then-throw':
    parentPort.postMessage({ state: new Uint8Array([0, 0]), code: '', stdin: '' });
    throw Error('Failure after result');
  case 'hang': setInterval(() => {}, 1000); break;
  case 'memory': {
    const retained = [];
    while (true) retained.push(Array.from({ length: 100000 }, (_, index) => ({ index, payload: 'memory fixture' })));
  }
  default: parentPort.postMessage({ state: new Uint8Array([0, 0]), code: 'healthy', stdin: '' });
}
