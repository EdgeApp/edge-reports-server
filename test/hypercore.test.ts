import { expect } from 'chai'
import { after, before, describe, it } from 'mocha'
import * as nodeFetch from 'node-fetch'

import { processChangeNowTx } from '../src/partners/changenow'
import { processExolixTx } from '../src/partners/exolix'
import { processLetsExchangeTx } from '../src/partners/letsexchange'
import { processLifiTx } from '../src/partners/lifi'
import { processSideshiftTx } from '../src/partners/sideshift'
import { PluginParams } from '../src/types'
import { createTokenId } from '../src/util/asEdgeTokenId'
import { noopLog } from './noopLog'

const pluginParams: PluginParams = { settings: {}, apiKeys: {}, log: noopLog }

describe('HyperCore token ids', function() {
  it('keeps a 16-byte token id', function() {
    expect(
      createTokenId('hypercore', 'USDC', '0x6d1e7cde53bA9467B783Cb7c530CE054')
    ).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
  })

  it('strips the zero padding of a 20-byte token id', function() {
    expect(
      createTokenId(
        'hypercore',
        'USDC',
        '0x6d1e7cde53bA9467B783Cb7c530CE05400000000'
      )
    ).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
  })

  it('reads the HYPE id as the native coin', function() {
    for (const id of [
      '0x0d01dc56dcaaca66ad901c959b4011ec',
      '0x0D01DC56DcaaCa66aD901c959B4011ec00000000'
    ]) {
      expect(createTokenId('hypercore', 'HYPE', id)).to.equal(null)
    }
  })

  it('rejects an EVM address', function() {
    expect(() =>
      createTokenId(
        'hypercore',
        'USDC',
        '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'
      )
    ).to.throw(
      'Invalid HyperCore token id "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" for USDC'
    )
  })
})

describe('Exolix HyperCore', function() {
  const makeOrder = (coinCode: string, contract: string | null): unknown => ({
    id: 'order',
    status: 'success',
    coinFrom: { coinCode: 'ETH', network: 'ETH', contract: null },
    coinTo: { coinCode, network: 'HYPE', contract },
    amount: 0.05,
    amountTo: 1.4,
    depositAddress: 'deposit',
    withdrawalAddress: 'withdrawal',
    hashIn: { hash: 'in' },
    hashOut: { hash: 'out' },
    createdAt: '2026-09-29T00:00:00.000Z'
  })

  it('reads the HYPE network as HyperCore', function() {
    const tx = processExolixTx(
      makeOrder('HYPE', '0x0d01dc56dcaaca66ad901c959b4011ec')
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutEvmChainId).to.equal(undefined)
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('reads a HyperCore token', function() {
    const tx = processExolixTx(
      makeOrder('USDC', '0x6d1e7cde53ba9467b783cb7c530ce054')
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
  })

  it('reads HYPE without a contract as the native coin', function() {
    const tx = processExolixTx(makeOrder('HYPE', null))
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('knows the tokens Exolix lists without a contract', function() {
    const tx = processExolixTx(makeOrder('PURR', null))
    expect(tx.payoutTokenId).to.equal('c1fb593aeffbeb02f85e0308e9956a90')
  })

  it('never reads an unknown token as HYPE', function() {
    expect(() => processExolixTx(makeOrder('NEW', null))).to.throw(
      'Missing HyperCore token id for NEW'
    )
  })
})

interface LifiToken {
  address?: string
  chainId: number
  symbol: string
  decimals: number
  coinKey?: string
}

describe('LI.FI HyperCore', function() {
  const makeTransfer = (
    payoutToken: LifiToken,
    payoutDecimals = 18
  ): { sending: unknown; receiving: unknown; [key: string]: unknown } => ({
    sending: {
      txHash: '0xsend',
      amount: '20000000',
      token: {
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        chainId: 42161,
        symbol: 'USDC',
        decimals: 6,
        coinKey: 'USDC'
      },
      gasToken: {
        address: '0x0000000000000000000000000000000000000000',
        chainId: 42161,
        symbol: 'ETH',
        decimals: 18,
        coinKey: 'ETH'
      },
      timestamp: 1790640000
    },
    receiving: {
      txHash: '0xreceive',
      amount: '1885000000',
      token: payoutToken,
      gasToken: {
        address: '0x0D01DC56DcaaCa66aD901c959B4011ec00000000',
        chainId: payoutToken.chainId,
        symbol: 'HYPE',
        decimals: payoutDecimals,
        coinKey: 'HYPE'
      },
      timestamp: 1790640060
    },
    toAddress: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94',
    status: 'DONE'
  })

  it('reads chain 1337 as HyperCore', function() {
    const tx = processLifiTx(
      makeTransfer(
        {
          address: '0x6d1e7cde53bA9467B783Cb7c530CE05400000000',
          chainId: 1337,
          symbol: 'USDC',
          decimals: 8
        },
        8
      ),
      pluginParams
    )
    expect(tx.depositChainPluginId).to.equal('arbitrum')
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutEvmChainId).to.equal(undefined)
    expect(tx.payoutTokenId).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
    expect(tx.payoutAmount).to.equal(18.85)
  })

  it('reads HyperCore HYPE as the native coin', function() {
    const tx = processLifiTx(
      makeTransfer(
        {
          address: '0x0D01DC56DcaaCa66aD901c959B4011ec00000000',
          chainId: 1337,
          symbol: 'HYPE',
          decimals: 8,
          coinKey: 'HYPE'
        },
        8
      ),
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('reads chain 1337 as the sending chain', function() {
    const { sending, receiving, ...rest } = makeTransfer(
      {
        address: '0x6d1e7cde53bA9467B783Cb7c530CE05400000000',
        chainId: 1337,
        symbol: 'USDC',
        decimals: 8
      },
      8
    )
    const tx = processLifiTx(
      { ...rest, sending: receiving, receiving: sending },
      pluginParams
    )
    expect(tx.depositChainPluginId).to.equal('hypercore')
    expect(tx.depositEvmChainId).to.equal(undefined)
    expect(tx.depositTokenId).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
    expect(tx.depositAmount).to.equal(18.85)
    expect(tx.payoutChainPluginId).to.equal('arbitrum')
  })

  // LI.FI reports USDC as the gas token on many HyperCore transfers:
  const withUsdcGas = (token: LifiToken): ReturnType<typeof makeTransfer> => {
    const transfer = makeTransfer(token)
    const receiving = Object.assign({}, transfer.receiving, {
      gasToken: {
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        chainId: 1337,
        symbol: 'USDC',
        decimals: 6,
        coinKey: 'USDC'
      }
    })
    return { ...transfer, receiving }
  }

  it('reads HYPE as native when the gas token is USDC', function() {
    const tx = processLifiTx(
      withUsdcGas({
        address: '0x0D01DC56DcaaCa66aD901c959B4011ec00000000',
        chainId: 1337,
        symbol: 'HYPE',
        decimals: 8,
        coinKey: 'HYPE'
      }),
      pluginParams
    )
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('reads perps USDC as USDC, not as the native coin', function() {
    const tx = processLifiTx(
      withUsdcGas({
        address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
        chainId: 1337,
        symbol: 'USDC',
        decimals: 6,
        coinKey: 'USDC'
      }),
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
  })

  const hype: LifiToken = {
    address: '0x0D01DC56DcaaCa66aD901c959B4011ec00000000',
    chainId: 1337,
    symbol: 'HYPE',
    decimals: 8
  }

  it('rejects an empty or malformed amount', function() {
    for (const amount of ['', ' ', 'abc']) {
      const transfer = makeTransfer(hype)
      for (const side of ['sending', 'receiving']) {
        const changed = Object.assign({}, transfer[side], { amount })
        expect(() =>
          processLifiTx({ ...transfer, [side]: changed }, pluginParams)
        ).to.throw('Invalid amount in 0xsend')
      }
    }
  })

  it('reads the USD value, or -1 when there is none', function() {
    const getUsdValue = (sent?: string, received?: string): number => {
      const transfer = makeTransfer(hype)
      const sending = Object.assign({}, transfer.sending, { amountUSD: sent })
      const receiving = Object.assign({}, transfer.receiving, {
        amountUSD: received
      })
      return processLifiTx({ ...transfer, sending, receiving }, pluginParams)
        .usdValue
    }
    expect(getUsdValue('20.5', '20')).to.equal(20.5)
    expect(getUsdValue('', '20')).to.equal(20)
    expect(getUsdValue('', '')).to.equal(-1)
    expect(getUsdValue()).to.equal(-1)
    expect(getUsdValue('abc')).to.equal(-1)
  })

  it('rejects a HyperCore token without an address', function() {
    expect(() =>
      processLifiTx(
        makeTransfer({ chainId: 1337, symbol: 'USDC', decimals: 8 }),
        pluginParams
      )
    ).to.throw('Missing HyperCore token id for USDC')
  })

  it('reads an unfinished transfer as "other"', function() {
    const transfer = makeTransfer(hype)
    expect(processLifiTx(transfer, pluginParams).status).to.equal('complete')
    expect(
      processLifiTx({ ...transfer, status: 'PENDING' }, pluginParams).status
    ).to.equal('other')
  })

  it('still reads chain 999 as HyperEVM', function() {
    const tx = processLifiTx(
      makeTransfer({
        address: '0x0000000000000000000000000000000000000000',
        chainId: 999,
        symbol: 'HYPE',
        decimals: 18,
        coinKey: 'HYPE'
      }),
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hyperevm')
    expect(tx.payoutEvmChainId).to.equal(999)
    expect(tx.payoutTokenId).to.equal(null)
  })
})

describe('Hyperliquid orders that need a coin list', function() {
  // Rows from the live ChangeNOW and SideShift coin lists, cut to the fields we
  // read. The LetsExchange orders below carry their own contracts:
  const coinLists: { [url: string]: unknown } = {
    'https://api.changenow.io/v2/exchange/currencies?active=true': [
      { ticker: 'eth', network: 'eth', legacyTicker: 'eth' },
      { ticker: 'hype', network: 'hyperevm', legacyTicker: 'hype' }
    ],
    'https://api.letsexchange.io/api/v1/coins': [],
    'https://sideshift.ai/api/v2/coins': [
      { coin: 'ETH', networks: ['ethereum'] },
      { coin: 'HYPE', networks: ['hyperevm'] },
      {
        coin: 'USDT0',
        networks: ['hyperevm'],
        tokenDetails: {
          hyperevm: {
            contractAddress: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb'
          }
        }
      }
    ]
  }

  const fetchModule: { default: unknown } = nodeFetch
  const originalFetch = fetchModule.default
  before(function() {
    fetchModule.default = async (url: string) => {
      const list = coinLists[url]
      if (list == null) throw new Error(`Unexpected fetch: ${url}`)
      return new nodeFetch.Response(JSON.stringify(list))
    }
  })
  after(function() {
    fetchModule.default = originalFetch
  })

  it('reads the ChangeNOW hyperevm network', async function() {
    const tx = await processChangeNowTx(
      {
        createdAt: '2026-12-26T00:00:00.000',
        requestId: 'order',
        status: 'finished',
        payin: {
          currency: 'eth',
          network: 'eth',
          address: 'deposit',
          amount: 0.05
        },
        payout: {
          currency: 'hype',
          network: 'hyperevm',
          address: 'withdrawal',
          amount: 1.4
        }
      },
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hyperevm')
    expect(tx.payoutEvmChainId).to.equal(999)
    expect(tx.payoutTokenId).to.equal(null)
  })

  const makeSideshiftOrder = (settleAsset: string): unknown => ({
    id: 'order',
    status: 'settled',
    depositAddress: { address: 'deposit' },
    depositAsset: 'ETH',
    depositNetwork: 'ethereum',
    invoiceAmount: '0.05',
    settleAddress: { address: 'withdrawal' },
    settleAmount: '1.4',
    settleAsset,
    settleNetwork: 'hyperevm',
    createdAt: '2026-12-26T00:00:00.000Z'
  })

  it('reads the SideShift hyperevm network', async function() {
    const tx = await processSideshiftTx(
      makeSideshiftOrder('HYPE'),
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hyperevm')
    expect(tx.payoutEvmChainId).to.equal(999)
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('reads SideShift USDT on HyperEVM as USDT0', async function() {
    const tx = await processSideshiftTx(
      makeSideshiftOrder('USDT'),
      pluginParams
    )
    expect(tx.payoutChainPluginId).to.equal('hyperevm')
    expect(tx.payoutTokenId).to.equal(
      'b8ce59fc3717ada4c02eadf9682a9e934f625ebb'
    )
  })

  for (const field of ['invoiceAmount', 'settleAmount']) {
    for (const amount of ['abc', '', ' ']) {
      it(`rejects a SideShift ${field} of "${amount}"`, async function() {
        const order = Object.assign({}, makeSideshiftOrder('HYPE'), {
          [field]: amount
        })
        let message = ''
        await processSideshiftTx(order, pluginParams).catch(
          (error: unknown) => {
            message = String(error)
          }
        )
        expect(message).to.contain('Invalid amount in order')
      })
    }
  }

  const processLetsExchangeOrder = async (
    coin: string,
    contract: string | null,
    overrides: { [field: string]: string } = {}
  ): ReturnType<typeof processLetsExchangeTx> =>
    await processLetsExchangeTx(
      {
        status: 'success',
        transaction_id: 'order',
        deposit: 'deposit',
        coin_from: 'BTC',
        deposit_amount: '0.05',
        withdrawal: 'withdrawal',
        coin_to: coin,
        withdrawal_amount: '1.4',
        created_at: '2026-12-26 00:00:00',
        coin_from_network: 'BTC',
        coin_to_network: 'HYPE',
        coin_to_contract_address: contract,
        ...overrides
      },
      {
        ...pluginParams,
        apiKeys: { affiliateId: 'affiliate', apiKey: 'key' }
      }
    )

  it('reads the LetsExchange HYPE network as HyperCore', async function() {
    const tx = await processLetsExchangeOrder(
      'HYPE',
      '0x0d01dc56dcaaca66ad901c959b4011ec'
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutEvmChainId).to.equal(undefined)
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('reads LetsExchange HYPE without a contract as native', async function() {
    const tx = await processLetsExchangeOrder('HYPE', null)
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal(null)
  })

  it('never reads a LetsExchange token without an id as HYPE', async function() {
    // LetsExchange also sends placeholders for a missing contract:
    for (const contract of [null, '0', 'USDC']) {
      let message = ''
      await processLetsExchangeOrder('USDC', contract).catch(
        (error: unknown) => {
          message = String(error)
        }
      )
      expect(message).to.contain('Missing HyperCore token id for USDC')
    }
  })

  for (const field of ['deposit_amount', 'withdrawal_amount']) {
    for (const amount of ['abc', '', ' ']) {
      it(`rejects a LetsExchange ${field} of "${amount}"`, async function() {
        let message = ''
        await processLetsExchangeOrder('HYPE', null, { [field]: amount }).catch(
          (error: unknown) => {
            message = String(error)
          }
        )
        expect(message).to.contain('Invalid amount in order')
      })
    }
  }

  it('allows blank amounts on an unfinished LetsExchange order', async function() {
    const tx = await processLetsExchangeOrder('HYPE', null, {
      status: 'wait',
      withdrawal_amount: ''
    })
    expect(tx.status).to.equal('pending')
    expect(tx.payoutAmount).to.equal(0)
  })

  it('reads a LetsExchange HyperCore token', async function() {
    const tx = await processLetsExchangeOrder(
      'USDC',
      '0x6d1e7cde53ba9467b783cb7c530ce054'
    )
    expect(tx.payoutChainPluginId).to.equal('hypercore')
    expect(tx.payoutTokenId).to.equal('6d1e7cde53ba9467b783cb7c530ce054')
  })
})
