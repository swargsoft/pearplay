import * as roomApi from '../backend/roomApi.js'
import os from 'bare-os'
import path from 'bare-path'

const storage = path.join(os.tmpdir(), 'pearplay-test-' + Date.now())

console.log('1. ready()')
await roomApi.ready({ storage })
console.log('   ✓ corestore + drive + keypair')

console.log('2. joinRoom()')
await roomApi.joinRoom({ topic: Buffer.alloc(32).fill(0xab).toString('hex') })
console.log('   ✓ autobase + transport')

console.log('3. addAudioFile()')
const key = await roomApi.addAudioFile({ name: 'test.mp3', buf: Buffer.from('fake-mp3-bytes') })
console.log('   ✓ key:', key)

console.log('4. listAudioFiles()')
const files = await roomApi.listAudioFiles()
console.log('   ✓ files:', files)

console.log('5. getAudioMeta()')
const meta = await roomApi.getAudioMeta({ name: 'test.mp3' })
console.log('   ✓ meta:', meta)

console.log('6. appendToQueue()')
await roomApi.appendToQueue({ audioKey: 'test.mp3', name: 'test.mp3' })
console.log('   ✓ queued')

console.log('7. getNtpState()')
console.log('   ✓', roomApi.getNtpState())

console.log('8. getTransportStatus()')
console.log('   ✓', JSON.stringify(roomApi.getTransportStatus()))

console.log('9. destroy()')
await roomApi.destroy()
console.log('   ✓ clean shutdown')

console.log('\nAll checks passed.')
Bare.exit(0)
