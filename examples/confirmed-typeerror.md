# Crash when calling formatPrice with a missing currency

## Steps to reproduce

1. Save the snippet below as `repro.js`
2. Run `node repro.js`

```js
function formatPrice(amount, currency) {
  return currency.toUpperCase() + " " + amount.toFixed(2);
}
console.log(formatPrice(9.99));
```

## Expected behavior

It should print `USD 9.99` using the default currency.

## Actual behavior

It crashes with TypeError: Cannot read properties of undefined (reading 'toUpperCase').

## Environment

Node v20.11.0 on Ubuntu 24.04, library version 2.3.1
