import { expect } from 'chai'
import { describe, it } from 'mocha'

import { processChangeAngelTx } from '../src/partners/changeangel'

const rawTx = {
  id: '9f2c4e6a8b0d1f3e5a7c9b1d3f5e7a90',
  status: 'complete',
  send: {
    coin: 'USDC',
    network: 'Base',
    amount: '500',
    chainId: 8453,
    contract: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
  },
  receive: {
    coin: 'ETH',
    network: 'Base',
    amount: '0.34798',
    chainId: 8453,
    contract: null
  },
  depositAddress: '0x3333333333333333333333333333333333333333',
  destination: '0x1111111111111111111111111111111111111111',
  createdAt: 1798200000,
  depositTx: '0xaa',
  payoutTx: '0xbb'
}

describe('changeangel', function() {
  it('turns a swap into a StandardTx', function() {
    expect(processChangeAngelTx(rawTx)).deep.equals({
      status: 'complete',
      orderId: rawTx.id,
      countryCode: null,
      depositTxid: '0xaa',
      depositAddress: rawTx.depositAddress,
      depositCurrency: 'USDC',
      depositChainPluginId: 'base',
      depositEvmChainId: 8453,
      depositTokenId: '833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      depositAmount: 500,
      direction: null,
      exchangeType: 'swap',
      paymentType: null,
      payoutTxid: '0xbb',
      payoutAddress: rawTx.destination,
      payoutCurrency: 'ETH',
      payoutChainPluginId: 'base',
      payoutEvmChainId: 8453,
      payoutTokenId: null,
      payoutAmount: 0.34798,
      timestamp: 1798200000,
      isoDate: new Date(1798200000 * 1000).toISOString(),
      usdValue: -1,
      rawTx
    })
  })

  it('maps the statuses, also ones added later', function() {
    const map = (status: string): string =>
      processChangeAngelTx({
        ...rawTx,
        status,
        depositTx: null,
        payoutTx: null
      }).status
    expect(map('deposit')).equals('pending')
    expect(map('held')).equals('blocked')
    expect(map('something new')).equals('other')
  })
})
