// Moonpay transaction and currency payloads for the POL/MATIC rename tests.
//
// Transactions are stored production rawTx documents trimmed to the fields the
// cleaners read; ids, hashes and wallet addresses are placeholders. Currency
// records are /v3/currencies entries (2026-12-10) trimmed to id, type, name,
// code, isSuspended and metadata.

export const buyMaticPolygon2022 = {
  baseCurrency: {
    id: '9a15ddd9-eed5-42b3-aae3-7589ee736985',
    type: 'fiat',
    name: 'Israeli New Shekel',
    code: 'ils'
  },
  baseCurrencyAmount: 478.47,
  baseCurrencyId: '9a15ddd9-eed5-42b3-aae3-7589ee736985',
  cardType: 'card',
  country: 'ISR',
  createdAt: '2022-06-17T01:19:51.140Z',
  id: '00000000-0000-0000-0000-000000000001',
  status: 'completed',
  quoteCurrencyAmount: 334.2,
  paymentMethod: 'credit_debit_card',
  cryptoTransactionId:
    '0x1111111111111111111111111111111111111111111111111111111111111111',
  currency: {
    id: '34c3ed5f-0f60-497d-b31a-04065047aa2c',
    type: 'crypto',
    name: 'Polygon (Polygon)',
    code: 'matic_polygon',
    metadata: {
      contractAddress: '0x0000000000000000000000000000000000001010',
      coinType: '966',
      chainId: '137',
      networkCode: 'polygon'
    }
  },
  walletAddress: '0xabababababababababababababababababababab'
}

export const sellPolPolygon2026 = {
  baseCurrency: {
    id: 'f9b4adee-95e0-4d31-b22e-86a61b1040fd',
    type: 'crypto',
    name: 'POL',
    code: 'pol_polygon',
    metadata: {
      contractAddress: '0x0000000000000000000000000000000000000000',
      coinType: null,
      chainId: '137',
      networkCode: 'polygon'
    }
  },
  baseCurrencyAmount: 4782.2,
  baseCurrencyId: 'f9b4adee-95e0-4d31-b22e-86a61b1040fd',
  country: 'USA',
  createdAt: '2026-11-16T19:28:21.806Z',
  id: '00000000-0000-0000-0000-000000000002',
  status: 'completed',
  quoteCurrencyAmount: 367.62,
  depositHash:
    '0x2222222222222222222222222222222222222222222222222222222222222222',
  quoteCurrency: {
    id: 'edd81f1f-f735-4692-b410-6def107f17d2',
    type: 'fiat',
    name: 'US Dollar',
    code: 'usd'
  },
  payoutMethod: 'cash_app'
}

export const buyPolEthereum2024 = {
  baseCurrency: {
    id: 'edd81f1f-f735-4692-b410-6def107f17d2',
    type: 'fiat',
    name: 'US Dollar',
    code: 'usd'
  },
  baseCurrencyAmount: 40.18,
  baseCurrencyId: 'edd81f1f-f735-4692-b410-6def107f17d2',
  cardType: 'card',
  country: 'USA',
  createdAt: '2024-10-02T19:01:07.627Z',
  id: '00000000-0000-0000-0000-000000000003',
  status: 'completed',
  quoteCurrencyAmount: 104.7,
  paymentMethod: 'credit_debit_card',
  cryptoTransactionId:
    '0x3333333333333333333333333333333333333333333333333333333333333333',
  currency: {
    id: '3dc0d50d-b3a0-4aec-b1d6-6d00f7b70830',
    type: 'crypto',
    name: 'POL (ERC-20)',
    code: 'pol',
    metadata: {
      contractAddress: '0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6',
      coinType: null,
      chainId: '1',
      networkCode: 'ethereum'
    }
  },
  walletAddress: '0xabababababababababababababababababababab'
}

export const moonpayPolMaticCurrencies = {
  matic: {
    id: 'b1f332ac-0cf8-421d-9ce5-1f6934ebca26',
    type: 'crypto',
    name: 'Polygon (ERC-20)',
    code: 'matic',
    isSuspended: true,
    metadata: {
      contractAddress: '0x7D1AfA7B718fb893dB30A3aBc0Cfc608AaCfeBB0',
      coinType: null,
      chainId: '1',
      networkCode: 'ethereum'
    }
  },
  matic_polygon: {
    id: '34c3ed5f-0f60-497d-b31a-04065047aa2c',
    type: 'crypto',
    name: 'Polygon (Polygon)',
    code: 'matic_polygon',
    isSuspended: true,
    metadata: {
      contractAddress: '0x0000000000000000000000000000000000001010',
      coinType: '966',
      chainId: '137',
      networkCode: 'polygon'
    }
  },
  pol: {
    id: '3dc0d50d-b3a0-4aec-b1d6-6d00f7b70830',
    type: 'crypto',
    name: 'POL',
    code: 'pol',
    isSuspended: false,
    metadata: {
      contractAddress: '0x455e53CBB86018Ac2B8092FdCd39d8444aFFC3F6',
      coinType: null,
      chainId: '1',
      networkCode: 'ethereum'
    }
  },
  pol_polygon: {
    id: 'f9b4adee-95e0-4d31-b22e-86a61b1040fd',
    type: 'crypto',
    name: 'POL',
    code: 'pol_polygon',
    isSuspended: false,
    metadata: {
      contractAddress: '0x0000000000000000000000000000000000000000',
      coinType: null,
      chainId: '137',
      networkCode: 'polygon'
    }
  }
}
