# Cómo se decide un sorteo en qori

Este documento es la especificación completa. Con ella y con los datos que
publica cada sorteo, cualquiera puede repetirlo y llegar al mismo resultado.

La seguridad no depende de esconder el código, que es abierto, sino de dos
cosas: un secreto que fijamos **antes** de vender y un valor al azar que no
existe hasta **después** de cerrar la lista de participantes.

## Las cuatro piezas

| Pieza | Qué es | Cuándo se publica |
|---|---|---|
| `commitment` | `sha256(semilla)`, la huella de una semilla secreta de 256 bits | al abrir la venta |
| `ticketsRoot` | la huella de la lista completa de participantes | al cerrar la venta |
| `drandRound`, `drandValue` | el número y el valor de una ronda de [drand](https://drand.love) | la ronda, al cerrar; el valor lo emite drand segundos después |
| `serverSeed` | la semilla | al terminar la transmisión |

drand es una red pública de organizaciones independientes que emite un valor
al azar cada 30 segundos, firmado entre todas. Nadie puede conocerlo antes ni
elegirlo. Usamos su cadena original
(`8990e7a9aaed2ffed73dbd7092123d6f289930540d7651336225dc172e51b2ce`).

## Paso a paso

1. **Abrir.** Se genera la semilla y se publica su huella.
2. **Vender.** Cada ticket (o tarjeta de bingo) queda a nombre de su dueño.
3. **Cerrar.** A la hora anunciada se sella la lista y se publica su huella:

   ```
   sorteo:  sha256("número:dueño|número:dueño|…")      ordenado por número
   bingo:   sha256("nº:números:dueño|nº:números:dueño|…")  ordenado por nº de tarjeta
   ```

   `dueño` es un identificador interno, sin datos personales. `números` son los
   24 de la tarjeta, de menor a mayor y separados por comas. En ese mismo
   momento queda fijada la ronda: **la primera que drand emita después**.
4. **Sortear.** Cuando drand publica el valor:

   ```
   digest = HMAC-SHA256(clave = semilla, mensaje = "ronda:valor:raíz")
   ```

   Todo lo demás es una consecuencia de `digest`.
5. **Revelar.** Al terminar se publica la semilla.

### Del digest al resultado

Los primeros 128 bits de `digest` inicializan el generador `sfc32`.

- **Sorteo.** Se simulan los juegos del show, uno tras otro, y ganan los tickets
  que sobreviven a todos. Lo que se ve en pantalla es exactamente esa
  simulación. Código: `src/show.ts`, función `generateShowV3`.
- **Bingo.** Se barajan las 75 bolas (Fisher-Yates, tras descartar los primeros
  15 valores del generador). Gana la tarjeta que se completa con la bola más
  temprana; si son varias con la misma bola, el premio se reparte en partes
  iguales. Código: `src/lib/bingo.ts`, función `ballOrder`.

## Quién podría hacer trampa, y por qué no puede

| Intento | Por qué falla |
|---|---|
| qori elige una semilla que le convenga | La semilla se fija al abrir, cuando no existen ni la lista ni el valor de drand. Cambiarla después rompe `commitment`. |
| qori agrega, quita o cambia a alguien al ver el azar | La huella de la lista es pública antes de que drand emita el valor. Cambiar una entrada da otra huella. |
| Alguien compra el ticket que va a ganar | Haría falta conocer la semilla y un valor de drand que todavía no existe. |
| qori no realiza un sorteo cuyo resultado no le gusta | La ronda y la huella quedan publicadas al cerrar. Cancelar después de ese punto quedaría a la vista de todos. |

Lo que este sistema **no** demuestra es que cada cuenta sea una persona distinta
ni que un premio se haya entregado. Para lo primero vigilamos las cuentas que
comparten conexión; lo segundo se resuelve con el código de canje de cada
ganador.

## Compruébalo

- En el sitio: [qori.cc/verificar](https://qori.cc/verificar). El cálculo corre en
  tu navegador y el valor se le pide directamente a drand.
- Con este repositorio y [Bun](https://bun.sh):

  ```bash
  bun install
  bun scripts/verify.ts nombre-del-sorteo
  bun scripts/verify.ts --all
  ```

- Por tu cuenta, con los datos de `https://qori.cc/api/raffles/<slug>` y
  `/raffles/<slug>/show` (sorteos) o `/raffles/<slug>/bingo/audit` (bingos).

## Versiones

Cada sorteo guarda la versión con la que se hizo (`fairness.version` y
`fairness.showVersion`) y se verifica siempre con ella. Las anteriores no se
modifican nunca.

| | Desde | Qué cambia |
|---|---|---|
| `version` 1 | agosto de 2026 | La ronda de drand era la que correspondía a la hora de cierre anunciada. |
| `version` 2 | diciembre de 2026 | La ronda es la primera posterior al sellado de la lista, así que la lista queda fijada antes de que exista el azar. |
| `showVersion` 1 | agosto de 2026 | Primero se elegía a los ganadores y el show los revelaba. |
| `showVersion` 2 | agosto de 2026 | Ganan los que sobreviven a los juegos. Desde 20 tickets; con menos usaba la 1. |
| `showVersion` 3 | diciembre de 2026 | La misma idea para cualquier cantidad de tickets y de ganadores, y el orden de los puestos también sale del azar. |
