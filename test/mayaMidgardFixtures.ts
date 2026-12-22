// Raw Midgard /v2/actions?txid= replies captured from midgard.mayachain.info
// on 2026-12-18 by test/maya.nettest.ts. Replayed offline in thorchain.test.ts.

export const proofActions: unknown[] = [
  {
    date: '1793978704917329759',
    height: '19160798',
    in: [
      {
        address: 'maya1kp68vjldscfw5ke6gktyaufkvq8gzh2ky76sjr',
        coins: [
          {
            amount: '447551427703787',
            asset: 'MAYA.CACAO'
          }
        ],
        txID: '82B3E5BE5ED49C85532BBC795AFC0E77634CD138521ABA33F072072687BD3CE5'
      }
    ],
    metadata: {
      swap: {
        affiliateAddress: 'ej',
        affiliateFee: '75',
        inPriceUSD: '0.12038103551968703',
        isStreamingSwap: true,
        liquidityFee: '256072737363',
        memo:
          '=:BTC.BTC:bc1q5fjap883afa42m2x0qjtmch7armddx3lk8xvdn:0/5/0:ej:75',
        networkFees: [
          {
            amount: '131',
            asset: 'BTC.BTC'
          }
        ],
        outPriceUSD: '75995.11641986712',
        streamingSwapMeta: {
          count: '6',
          depositedCoin: {
            amount: '447551427703787',
            asset: 'MAYA.CACAO'
          },
          inCoin: {
            amount: '447551427703787',
            asset: 'MAYA.CACAO'
          },
          interval: '5',
          lastHeight: '19160823',
          outCoin: {
            amount: '7065638',
            asset: 'BTC.BTC'
          },
          outEstimation: '3364442911963',
          quantity: '6'
        },
        swapSlip: '11',
        swapTarget: '0'
      }
    },
    out: [
      {
        address: 'bc1q5fjap883afa42m2x0qjtmch7armddx3lk8xvdn',
        coins: [
          {
            amount: '7012515',
            asset: 'BTC.BTC'
          }
        ],
        height: '19160832',
        txID: '9A73170EC0AD08699A4216C8EFD17958A73C34F437DA89E3381FD9580431F7E6'
      },
      {
        address: 'maya1kp68vjldscfw5ke6gktyaufkvq8gzh2ky76sjr',
        affiliate: true,
        coins: [
          {
            amount: '3364442911963',
            asset: 'MAYA.CACAO'
          }
        ],
        height: '19160824',
        txID: ''
      }
    ],
    pools: ['BTC.BTC'],
    status: 'success',
    type: 'swap'
  }
]

export const mayaPayoutActions: unknown[] = [
  {
    date: '1777326220475739116',
    height: '16312055',
    in: [
      {
        address: '1Ls8NPFXvAK34AGAkzpj5tsJ5vytBB5o4o',
        coins: [
          {
            amount: '13011',
            asset: 'BTC.BTC'
          }
        ],
        txID: 'F31DE6E1562AAA4B6BEAC84577B320282CD574214DFB209EB38EEDF8B74E2BD4'
      }
    ],
    metadata: {
      swap: {
        affiliateAddress: 'ej',
        affiliateFee: '75',
        inPriceUSD: '76880.78737528973',
        isStreamingSwap: true,
        liquidityFee: '2063535502',
        memo:
          '=:MAYA.MAYA:maya1ul9kyc2txf3927z6l5nz0nhc9km3fwny0kywkz:0/5/0:ej:75',
        networkFees: [],
        outPriceUSD: '41794.89181049776',
        streamingSwapMeta: {
          count: '2',
          depositedCoin: {
            amount: '13011',
            asset: 'BTC.BTC'
          },
          inCoin: {
            amount: '13011',
            asset: 'BTC.BTC'
          },
          interval: '5',
          lastHeight: '16312060',
          outCoin: {
            amount: '23843',
            asset: 'MAYA.MAYA'
          },
          outEstimation: '6868232357',
          quantity: '2'
        },
        swapSlip: '43',
        swapTarget: '0'
      }
    },
    out: [
      {
        address: 'maya1kp68vjldscfw5ke6gktyaufkvq8gzh2ky76sjr',
        affiliate: true,
        coins: [
          {
            amount: '6868232357',
            asset: 'MAYA.CACAO'
          }
        ],
        height: '16312061',
        txID: '0000000000000000000000000000000000000000000000000000000000000001'
      },
      {
        address: 'maya1ul9kyc2txf3927z6l5nz0nhc9km3fwny0kywkz',
        coins: [
          {
            amount: '23664',
            asset: 'MAYA.MAYA'
          }
        ],
        height: '16312060',
        txID: ''
      }
    ],
    pools: ['BTC.BTC', 'MAYA.MAYA'],
    status: 'success',
    type: 'swap'
  }
]
