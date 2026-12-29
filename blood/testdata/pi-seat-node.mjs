// Runs Node's `runAcpSeat` for the request in the file named by the first argument and prints the result.
import { readFileSync } from 'node:fs'
import { runAcpSeat } from '../../crew/acp/seat.mjs'

console.log(JSON.stringify(await runAcpSeat(JSON.parse(readFileSync(process.argv[2], 'utf8')))))
