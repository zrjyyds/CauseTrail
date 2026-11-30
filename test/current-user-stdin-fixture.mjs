import { createInterface } from 'node:readline/promises'
const terminal = createInterface({ input: process.stdin, output: process.stdout })
try {
  const response = await terminal.question('INPUT_INTERFACE_TEST_ONLY\n')
  if (response !== 'INPUT_INTERFACE_TEST_ONLY') process.exitCode = 73
  else console.log('INPUT_RECEIVED_NO_SIDE_EFFECTS')
} finally { terminal.close() }
