const CDN = 'https://cdn.jsdelivr.net/npm';

/** A page to write and run queries against the GraphQL endpoint of the same server. */
export const PLAYGROUND = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Marquez GraphQL</title>
    <style>
      body { margin: 0; }
      #graphiql { height: 100dvh; }
    </style>
    <link rel="stylesheet" href="${CDN}/graphiql@3.9.0/graphiql.min.css" crossorigin="anonymous"
      integrity="sha384-QMux00XgRtwRLSYIY3kw2rj1ovk5AuuliAchk+HSQbqdbGFnz9GYuqIlOqxhwCE2" />
    <script src="${CDN}/react@18.3.1/umd/react.production.min.js" crossorigin="anonymous"
      integrity="sha384-DGyLxAyjq0f9SPpVevD6IgztCFlnMF6oW/XQGmfe+IsZ8TqEiDrcHkMLKI6fiB/Z"></script>
    <script src="${CDN}/react-dom@18.3.1/umd/react-dom.production.min.js" crossorigin="anonymous"
      integrity="sha384-gTGxhz21lVGYNMcdJOyq01Edg0jhn/c22nsx0kyqP0TxaV5WVdsSH1fSDUf5YJj1"></script>
    <script src="${CDN}/graphiql@3.9.0/graphiql.min.js" crossorigin="anonymous"
      integrity="sha384-8NGfVj4CVlqHajlZj+bPJT4thxPMHMJYn7DWK2CvtopLd02E7qsPHazniBYvVjOO"></script>
  </head>
  <body>
    <div id="graphiql">Loading…</div>
    <script>
      const url = new URL('/api/v1-beta/graphql', location.href).href;
      ReactDOM.createRoot(document.getElementById('graphiql')).render(
        React.createElement(GraphiQL, {
          fetcher: GraphiQL.createFetcher({ url }),
          defaultQuery: '{\\n  jobs {\\n    name\\n    namespace { name }\\n    currentVersion {\\n      inputs { name }\\n      outputs { name }\\n    }\\n  }\\n}\\n',
        }),
      );
    </script>
  </body>
</html>
`;
