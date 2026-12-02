# Ephor

Ephor monitors self-hosted VPN entry points from the terminal. It shows
whether TCP or HTTPS checks reach your endpoints from the countries you
select, and keeps a journal of incidents while the collector is running.
A successful check confirms reachability of the entry point, not a
working VPN tunnel.

Requires Node.js 24 or newer. The package is `ephorate`; the command is `ephor`.

```sh
npm install --global ephorate
ephor --version
```

- [Installation and setup guide](https://github.com/artskadin/ephor#readme)
- [Быстрый старт на русском](https://github.com/artskadin/ephor/blob/main/README.ru.md)
- [Report an issue](https://github.com/artskadin/ephor/issues)
