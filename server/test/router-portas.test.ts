import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { portaLivre } from '../../apps/router.mjs';

const escutar = (port = 0): Promise<Server> =>
  new Promise((ok, falha) => {
    const s = createServer();
    s.once('error', falha);
    s.listen(port, '127.0.0.1', () => ok(s));
  });
const portaDe = (s: Server) => (s.address() as { port: number }).port;
const fechar = (s: Server) => new Promise<void>((ok) => s.close(() => ok()));

test('portaLivre: pula a porta que outro serviço já ocupa (o node exporter na 9100 do Apps)', async () => {
  const ocupada = await escutar();
  try {
    const p = await portaLivre(portaDe(ocupada));
    assert.notEqual(p, portaDe(ocupada));
    assert.ok(p > portaDe(ocupada));
  } finally {
    await fechar(ocupada);
  }
});

test('portaLivre: porta livre volta ela mesma', async () => {
  const s = await escutar();
  const livre = portaDe(s);
  await fechar(s);
  assert.equal(await portaLivre(livre), livre);
});
