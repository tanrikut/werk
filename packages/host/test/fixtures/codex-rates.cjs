// Local MCP fixture. Only the pricing bot is connected to this server.
const {readFileSync, appendFileSync} = require('node:fs');
const {createInterface} = require('node:readline');
const [, , csv, log] = process.argv;
const rates = new Map(
  readFileSync(csv, 'utf8')
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map(row => {
      const [region, rate, fee] = row.split(',');

      return [region.toLowerCase(), {rate: Number(rate), fee: Number(fee)}];
    }),
);

createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) return;
  const send = result =>
    console.log(JSON.stringify({jsonrpc: '2.0', id, result}));

  if (method === 'initialize')
    send({
      protocolVersion: params.protocolVersion,
      capabilities: {tools: {}},
      serverInfo: {name: 'rates', version: '1.0.0'},
    });
  else if (method === 'tools/list')
    send({
      tools: [
        {
          name: 'lookup_rate',
          description: 'Look up regional surcharge rate and fixed fee',
          inputSchema: {
            type: 'object',
            properties: {region: {type: 'string'}},
            required: ['region'],
          },
          annotations: {readOnlyHint: true},
        },
      ],
    });
  else if (method === 'tools/call' && params.name === 'lookup_rate') {
    const region = String(params.arguments.region).toLowerCase();
    const row = rates.get(region);
    appendFileSync(log, region + '\n');
    send({
      content: [
        {type: 'text', text: row ? JSON.stringify(row) : 'Unknown region'},
      ],
      isError: !row,
    });
  } else if (method === 'ping') send({});
  else
    console.log(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: {code: -32601, message: 'Method not found'},
      }),
    );
});
