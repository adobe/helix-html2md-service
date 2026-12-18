/*
 * Copyright 2019 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/* eslint-env mocha */
import { readFile } from 'fs/promises';
import dns from 'node:dns';
import assert from 'assert';
import { resolve } from 'path';
import { Request } from '@adobe/fetch';
import { main, createImageFilter } from '../src/index.js';
import { Nock, uncompress } from './utils.js';

function reqUrl(path = '/', init = {}) {
  const url = new URL('https://localhost');
  url.searchParams.append('org', 'owner');
  url.searchParams.append('site', 'repo');
  url.searchParams.append('sourceUrl', `https://www.example.com${path}`);
  url.searchParams.append('contentBusId', 'foo-id');
  return new Request(url.href, init);
}

const DUMMY_ENV = {
  MEDIAHANDLER_NOCACHE: true,
  AWS_PROFILE: 'dummy',
  AWS_REGION: 'us-easy-1',
  AWS_ACCESS_KEY_ID: 'dummy',
  AWS_SECRET_ACCESS_KEY: 'dummy',
};

function createRequest(body = {}) {
  return new Request('https://www.example.com/', {
    method: 'POST',
    headers: {
      authorization: 'Bearer 1234',
      'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      org: 'owner',
      site: 'repo',
      sourceUrl: 'https://www.example.com/',
      contentBusId: 'foo-id',
      ...body,
    }),
  });
}

describe('Index Tests', () => {
  let nock;
  let origLookup;
  before(() => {
    // the mediahandler resolves image hosts to reject internal addresses (SSRF protection),
    // so pretend that all (nocked) hosts resolve to a public address.
    origLookup = dns.promises.lookup;
    dns.promises.lookup = async () => [{ address: '93.184.215.14', family: 4 }];
  });

  after(() => {
    dns.promises.lookup = origLookup;
  });

  beforeEach(() => {
    nock = new Nock().env();
    delete process.env.AWS_PROFILE;
    Object.assign(process.env, {
      AWS_S3_REGION: 'us-east-1',
      AWS_S3_ACCESS_KEY_ID: 'dummy',
      AWS_S3_SECRET_ACCESS_KEY: 'dummy',
      MEDIAHANDLER_NOCACHE: 'true',
    });
  });

  afterEach(() => {
    nock.done();
  });

  for (const param of ['sourceUrl', 'site', 'org', 'contentBusId']) {
    it(`returns 400 for missing ${param}`, async () => {
      const url = new URL('https://localhost');
      url.searchParams.append('sourceUrl', 'https://www.example.com/foo.html');
      url.searchParams.append('org', 'org');
      url.searchParams.append('site', 'site');
      url.searchParams.append('contentBusId', 'contentBusId');
      url.searchParams.delete(param);
      const result = await main(new Request(url.href), { log: console });
      assert.strictEqual(result.status, 400);
      assert.deepStrictEqual(result.headers.plain(), {
        'cache-control': 'no-store, private, must-revalidate',
        'content-type': 'text/plain; charset=utf-8',
        'x-error': 'sourceUrl, site, org and contentBusID parameters are required.',
      });
    });
  }

  describe('image upload', () => {
    const testImagePath = resolve(__testdir, 'fixtures', '300.png');

    /**
     * The following test cases use the images.html fixture and allow the upload of all images.
     */
    [
      '*', // allow all
      'images.dummy.com', // allow images.dummy.com
      '*.dummy.com', // allow dummy.com subdomains
      'self https://images.dummy.com', // allow images.dummy.com with protocol, self explicitly
      'https://images.dummy.com/200', // allow images.dummy.com path ignored
    ].forEach((imgSrcPolicy) => {
      it(`uploads images to media-bus with to img-src policy '${imgSrcPolicy}'`, async () => {
        const headers = { authorization: 'Basic am9objpkb2U=' };
        const reqheaders = { ...headers };
        nock('https://www.example.com', { reqheaders })
          .get('/blog/article')
          .replyWithFile(200, resolve(__testdir, 'fixtures', 'images.html'), {
            'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
            'x-html2md-img-src': imgSrcPolicy,
          })
          .get('/missing.png')
          .reply(404)
          .get('/absolute.png')
          .basicAuth({ user: 'john', pass: 'doe' })
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/meta-image.png')
          .basicAuth({ user: 'john', pass: 'doe' })
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/blog/relative.png')
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/adobe/assets/urn:aaid:aem:abcd')
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          });
        nock('https://images.dummy.com', { reqheaders })
          .get('/300.png')
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          });
        nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
          .head('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227')
          .times(5)
          .reply(404)
          .put('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227?x-id=PutObject')
          .times(5)
          .reply(201);

        const expected = await readFile(resolve(__testdir, 'fixtures', 'images.md'), 'utf-8');
        const result = await main(reqUrl('/blog/article', { headers }), { log: console, env: DUMMY_ENV });
        assert.strictEqual(result.status, 200);

        const body = await uncompress(result);
        assert.strictEqual(body.markdown.trim(), expected.trim());
        assert.deepStrictEqual(body.media, [
          {
            uri: 'https://main--repo--owner.aem.page/media_1c2e2c6c049ccf4b583431e14919687f3a39cc227.png#width=300&height=300',
            hash: '1c2e2c6c049ccf4b583431e14919687f3a39cc227',
            contentType: 'image/png',
            width: '300',
            height: '300',
            uploaded: true,
            // ignore since it depends on the order in process-images
            originalUri: body.media[0].originalUri,
          },
        ]);
        const resHeaders = result.headers.plain();
        assert.deepStrictEqual(resHeaders, {
          'cache-control': 'no-store, private, must-revalidate',
          'content-encoding': 'gzip',
          'content-length': resHeaders['content-length'],
          'content-type': 'application/json; charset=utf-8',
          'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
          'x-source-location': 'https://www.example.com/blog/article',
        });
      });
    });

    /**
     * The following test cases use the images.html fixture but do not allow the upload of the
     * https://images.dummy.com/300.png image.
     */
    [
      '', // allow nothing but self
      'self', // allow nothing but self
      'assets.dummy.com', // unallowed subdomain
      '*dummy.com', // invalid subdomain
    ].forEach((imgSrcPolicy) => {
      it(`does upload images to media-bus sending no auth with img-src policy '${imgSrcPolicy}'`, async () => {
        const headers = { authorization: 'Basic am9objpkb2U=' };
        nock('https://www.example.com', { reqheaders: { ...headers } })
          .get('/blog/article')
          .replyWithFile(200, resolve(__testdir, 'fixtures', 'images.html'), {
            'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
            'x-html2md-img-src': imgSrcPolicy,
          })
          .get('/missing.png')
          .reply(404)
          .get('/absolute.png')
          .basicAuth({ user: 'john', pass: 'doe' })
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/meta-image.png')
          .basicAuth({ user: 'john', pass: 'doe' })
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/blog/relative.png')
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          })
          .get('/adobe/assets/urn:aaid:aem:abcd')
          .basicAuth({ user: 'john', pass: 'doe' })
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          });
        nock('https://images.dummy.com', { badheaders: ['authorization'] })
          .get('/300.png')
          .replyWithFile(200, testImagePath, {
            'content-type': 'image/png',
          });
        nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
          .head('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227')
          .times(5)
          .reply(404)
          .put('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227?x-id=PutObject')
          .times(5)
          .reply(201);

        const expected = await readFile(resolve(__testdir, 'fixtures', 'images.md'), 'utf-8');
        const result = await main(reqUrl('/blog/article', { headers }), { log: console, env: DUMMY_ENV });
        assert.strictEqual(result.status, 200);

        const body = await uncompress(result);
        assert.strictEqual(body.markdown.trim(), expected.trim());
        assert.deepStrictEqual(body.media, [
          {
            uri: 'https://main--repo--owner.aem.page/media_1c2e2c6c049ccf4b583431e14919687f3a39cc227.png#width=300&height=300',
            hash: '1c2e2c6c049ccf4b583431e14919687f3a39cc227',
            contentType: 'image/png',
            width: '300',
            height: '300',
            uploaded: true,
            // ignore since it depends on the order in process-images
            originalUri: body.media[0].originalUri,
          },
        ]);
        const resHeaders = result.headers.plain();
        assert.deepStrictEqual(resHeaders, {
          'cache-control': 'no-store, private, must-revalidate',
          'content-encoding': 'gzip',
          'content-length': resHeaders['content-length'],
          'content-type': 'application/json; charset=utf-8',
          'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
          'x-source-location': 'https://www.example.com/blog/article',
        });
      });
    });
  });

  it('returns 200 for a simple html', async () => {
    nock('https://www.example.com', {
      reqheaders: {
        authorization: 'Bearer 1234',
        'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
      },
    })
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'simple.html'), {
        'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      });
    const expected = await readFile(resolve(__testdir, 'fixtures', 'simple.md'), 'utf-8');
    const result = await main(
      reqUrl('/', {
        headers: {
          authorization: 'Bearer 1234',
          'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );
    assert.strictEqual(result.status, 200);

    const body = await uncompress(result);
    assert.strictEqual(body.markdown.trim(), expected.trim());
    assert.deepStrictEqual(body.media, []);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '190',
      'content-type': 'application/json; charset=utf-8',
      'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      'x-source-location': 'https://www.example.com/',
    });
  });

  for (const status of [
    { origin: 400, expected: 400, message: 'error fetching resource at https://www.example.com/' },
    { origin: 401, expected: 401, message: 'not authenticated to access resource: https://www.example.com/' },
    { origin: 403, expected: 404, message: 'not authorized to access resource: https://www.example.com/' },
    { origin: 404, expected: 404, message: 'resource not found: https://www.example.com/' },
  ]) {
    // eslint-disable-next-line no-loop-func
    it(`returns ${status.origin} for a ${status.expected} response`, async () => {
      nock('https://www.example.com').get('/').reply(status.origin);

      const result = await main(reqUrl('/'), { log: console });
      assert.strictEqual(result.status, status.expected);
      assert.strictEqual(await result.text(), '');
      assert.deepStrictEqual(result.headers.plain(), {
        'cache-control': 'no-store, private, must-revalidate',
        'content-type': 'text/plain; charset=utf-8',
        'x-error': status.message,
      });
    });
  }

  it('respect the explicit and implicit external url prefixes', async () => {
    nock('https://www.example.com', {
      reqheaders: {
        authorization: 'Bearer 1234',
        'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
      },
    })
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'external-images.html'), {
        'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      });
    const expected = await readFile(resolve(__testdir, 'fixtures', 'external-images.md'), 'utf-8');
    const result = await main(
      new Request('https://localhost', {
        method: 'POST',
        body: JSON.stringify({
          org: 'owner',
          site: 'repo',
          sourceUrl: 'https://www.example.com/',
          contentBusId: 'foo-id',
          features: {
            externalImageUrlPrefixes: [
              'https://images.dummy.com/',
            ],
          },
        }),
        headers: {
          authorization: 'Bearer 1234',
          'content-type': 'application/json',
          'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );
    assert.strictEqual(result.status, 200);

    const body = await uncompress(result);
    assert.strictEqual(body.markdown.trim(), expected.trim());
    assert.deepStrictEqual(body.media, []);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '346',
      'content-type': 'application/json; charset=utf-8',
      'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('returns 200 for a simple html (with unspread feature)', async () => {
    nock('https://www.example.com', {
      reqheaders: {
        authorization: 'Bearer 1234',
        'x-content-source-location': '/content/some-path/index?sig=signature&exp=2024-03-03T10:00:00.000Z',
      },
    })
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'unspread.html'), {
        'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      });
    const expected = await readFile(resolve(__testdir, 'fixtures', 'unspread.md'), 'utf-8');
    const result = await main(
      createRequest({
        features: {
          unspreadLists: true,
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );
    assert.strictEqual(result.status, 200);

    const body = await uncompress(result);
    assert.strictEqual(body.markdown.trim(), expected.trim());
    assert.deepStrictEqual(body.media, []);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '456',
      'content-type': 'application/json; charset=utf-8',
      'last-modified': 'Sat, 22 Feb 2031 15:28:00 GMT',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('returns 400 for bad json-ld', async () => {
    const html = `<html>
<head>
  <script type="application/ld+json">
    {"@context":"http://schema.org",.
  </script>
</head>

<body>
  <main>
    <div>
      <h1>Hello, World.</h1>
    </div>
  </main>
</body>

</html>
`;
    nock('https://www.example.com')
      .get('/')
      .reply(200, html);

    const result = await main(reqUrl('/'), { log: console, env: {} });
    assert.strictEqual(result.status, 400);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: invalid json-ld',
    });
  });

  it('returns 409 for too many different images', async () => {
    let html = '<html><body><main><div>';
    for (let i = 0; i < 201; i += 1) {
      html += `<img src="/image-${i}.png">`;
    }
    html += '</div></main></body>';

    nock('https://www.example.com')
      .get('/')
      .reply(200, html);

    const result = await main(reqUrl('/'), { log: console, env: {} });
    assert.strictEqual(result.status, 409);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: maximum number of images reached: 201 of 200 max.',
    });
  });

  it('honors maxImages limit', async () => {
    nock('https://www.example.com')
      .get(/\/image-\d+\.png/)
      .times(250)
      .replyWithFile(200, resolve(__testdir, 'fixtures', '300.png'), {
        'content-type': 'image/png',
      });

    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227')
      .times(250)
      .reply(404)
      .put('/foo-id/1c2e2c6c049ccf4b583431e14919687f3a39cc227?x-id=PutObject')
      .times(250)
      .reply(201);

    let html = '<html><body><main><div>';
    for (let i = 0; i < 250; i += 1) {
      html += `<img src="/image-${i}.png">`;
    }
    html += '</div></main></body>';

    nock('https://www.example.com')
      .get('/')
      .reply(200, html);

    const result = await main(
      createRequest({
        limits: {
          maxImages: 250,
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '3192',
      'content-type': 'application/json; charset=utf-8',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('returns 409 for large image', async () => {
    const size = 21 * 1024 * 1024;
    const hash = '13bbd992451d38da371304dc2915235eea710c0c7';

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'image-large.html'), {})
      .get('/large.png')
      .reply(200, Buffer.alloc(size), {
        'content-type': 'image/png',
        'content-length': size,
      });
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head(`/foo-id/${hash}`)
      .reply(404);

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 409);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: Image 1 exceeds allowed limit of 20.00MB',
    });
  });

  it('honors MEDIA_FETCH_TIMEOUT for image fetches', async () => {
    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'image-large.html'), {})
      .get('/large.png')
      .delay(100)
      .reply(200, Buffer.alloc(16), {
        'content-type': 'image/png',
      });

    const result = await main(createRequest(), {
      log: console,
      env: { ...DUMMY_ENV, MEDIA_FETCH_TIMEOUT: '10' },
    });
    assert.strictEqual(result.status, 200);
    const body = await uncompress(result);
    assert.match(body.markdown, /\[image0\]: about:error/);
    assert.deepStrictEqual(body.media, []);
  });

  it('returns 409 for several large images', async () => {
    const sizes = [24 * 1024 * 1024, 25 * 1024 * 1024];
    const hashes = ['1ed5bc62d0131875756fa12d396f3f9cf112c89ea', '120b6669c77e35fb2ad9563a4a048701b43948bd3'];

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'images-large.html'), {})
      .get('/large.png')
      .reply(200, Buffer.alloc(sizes[0]), {
        'content-type': 'image/png',
        'content-length': sizes[0],
      })
      .get('/large1.png')
      .reply(200, Buffer.alloc(sizes[1]), {
        'content-type': 'image/png',
        'content-length': sizes[1],
      });
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head(`/foo-id/${hashes[0]}`)
      .reply(404)
      .head(`/foo-id/${hashes[1]}`)
      .reply(404);

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 409);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: Images 1 and 2 exceed allowed limit of 20.00MB',
    });
  });

  it('returns 409 for large svg', async () => {
    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'svg.html'), {})
      .get('/icon.svg')
      .reply(200, Buffer.alloc(1024 * 1024), {
        'content-type': 'image/svg+xml',
        'content-length': 1024 * 1024,
      });
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/15c7644179be820f5d8ffff9703acca24d76e2a1e')
      .reply(404);

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 409);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: Image 1 failed validation: SVG is larger than 40KB: 1.0MB',
    });
  });

  it('honors maxSVGSize limit', async () => {
    const svg = Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<svg version="1.1" xmlns="http://www.w3.org/2000/svg">
  <rect width="100" height="100" fill="red"/><!-- ${'x'.repeat(1_000_000)} -->
</svg>`);
    assert.strictEqual(svg.length, 1000155);
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/1e64a18c490e4a547d3b09933b98c018fa0a3195c')
      .reply(404)
      .put('/foo-id/1e64a18c490e4a547d3b09933b98c018fa0a3195c?x-id=PutObject')
      .reply(201);

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'svg.html'), {})
      .get('/icon.svg')
      .reply(200, svg, {
        'content-type': 'image/svg+xml',
        'content-length': svg.length,
      });

    const result = await main(
      createRequest({
        limits: {
          maxSVGSize: 5 * 1024 * 1024,
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '597',
      'content-type': 'application/json; charset=utf-8',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('rejects invalid SVG', async () => {
    const svg = Buffer.from('<xml xmlns="http://www.w3.org/2000/svg"><circle cx="40" cy="40" r="24" style="stroke:#006600; fill:#00cc00"/></xml>');
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/199c601995c217244407df21d6a1d71b0e83f3ffb')
      .reply(404);

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'svg.html'), {})
      .get('/icon.svg')
      .reply(200, svg, {
        'content-type': 'image/svg+xml',
        'content-length': svg.length,
      });

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 409);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: Image 1 failed validation: Expected XML content with an SVG root item',
    });
  });

  it('accepts valid SVG', async () => {
    const svg = Buffer.from(`<?xml version="1.0" encoding="utf-8"?>
<svg version="1.1" xmlns="http://www.w3.org/2000/svg">
  <rect width="100" height="100" fill="red"/>
</svg>`);
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/17d55a1d5a57e8fcee802eec435599147fc0935dc')
      .reply(404)
      .put('/foo-id/17d55a1d5a57e8fcee802eec435599147fc0935dc?x-id=PutObject')
      .reply(201);

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'svg.html'), {})
      .get('/icon.svg')
      .reply(200, svg, {
        'content-type': 'image/svg+xml',
        'content-length': svg.length,
      });

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '597',
      'content-type': 'application/json; charset=utf-8',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('rejects invalid SVG, large image and ignores non image', async () => {
    const svg = Buffer.from('<xml xmlns="http://www.w3.org/2000/svg"><circle cx="40" cy="40" r="24" style="stroke:#006600; fill:#00cc00"/></xml>');
    nock('https://helix-media-bus.s3.us-east-1.amazonaws.com')
      .head('/foo-id/199c601995c217244407df21d6a1d71b0e83f3ffb')
      .reply(404)
      .head('/foo-id/1234dea2862775a45dbc9311cff50ae57eba56eba')
      .reply(404)
      .head('/foo-id/120b6669c77e35fb2ad9563a4a048701b43948bd3')
      .reply(404);

    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'svg-mix.html'), {})
      .get('/icon.svg')
      .reply(200, svg, {
        'content-type': 'image/svg+xml',
        'content-length': svg.length,
      })
      .get('/icon.txt')
      .reply(200, 'hello, world!', {
        'content-type': 'text/plain; charset=utf-8',
      })
      .get('/icon.png')
      .reply(200, Buffer.alloc(25 * 1024 * 1024), {
        'content-type': 'image/png',
        'content-length': 25 * 1024 * 1024,
      });

    const result = await main(createRequest(), { log: console, env: DUMMY_ENV });
    assert.strictEqual(result.status, 409);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: Images 1 and 3 have failed validation.',
    });
  });

  it('honors maxImageSize limit', async () => {
    const blobKey = '/foo-id/120b6669c77e35fb2ad9563a4a048701b43948bd3';
    nock('https://my-media-bus.s3.us-east-1.amazonaws.com')
      .head(blobKey)
      .reply(404)
      .post(blobKey)
      .query({ uploads: '' })
      .reply(200, `<?xml version="1.0" encoding="UTF-8"?>
        <InitiateMultipartUploadResult>
          <UploadId>test-upload-id</UploadId>
        </InitiateMultipartUploadResult>`)
      .put(blobKey)
      .query(true)
      .times(5)
      .reply(200, '', { ETag: '"test-etag"' })
      .post(blobKey)
      .query(true)
      .reply(200, `<?xml version="1.0" encoding="UTF-8"?>
        <CompleteMultipartUploadResult>
          <Location>https://my-media-bus.s3.us-east-1.amazonaws.com${blobKey}</Location>
        </CompleteMultipartUploadResult>`)
      .put(`${blobKey}?x-id=CopyObject`)
      .reply(200, '<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LastModified>2021-05-05T08:37:23.000Z</LastModified><ETag>&quot;f278c0035a9b4398629613a33abe6451&quot;</ETag></CopyObjectResult>');

    const imageBuffer = Buffer.alloc(25 * 1024 * 1024);
    nock('https://www.example.com')
      .get('/')
      .replyWithFile(200, resolve(__testdir, 'fixtures', 'image-large.html'), {})
      .get('/large.png')
      .reply(206, imageBuffer.subarray(0, 8192), {
        'content-type': 'image/png',
        'content-range': `bytes 0-8191/${imageBuffer.length}`,
        'content-length': 8192,
      })
      .get('/large.png')
      .reply(200, imageBuffer, {
        'content-type': 'image/png',
        'content-length': imageBuffer.length,
      });

    const result = await main(
      createRequest({
        limits: {
          maxImageSize: 30 * 1024 * 1024, // 30mb
        },
        mediaBucket: 'my-media-bus',
      }),
      {
        log: console,
        env: {
          MEDIAHANDLER_DISABLE_EXPECT_CONTINUE: true,
          ...DUMMY_ENV,
        },
      },
    );
    const expected = await readFile(resolve(__testdir, 'fixtures', 'image-large.md'), 'utf-8');
    const body = await uncompress(result);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(body.markdown.trim(), expected.trim());
    assert.deepStrictEqual(body.media, [
      {
        uri: 'https://main--repo--owner.aem.page/media_120b6669c77e35fb2ad9563a4a048701b43948bd3.png#width=0&height=0',
        hash: '120b6669c77e35fb2ad9563a4a048701b43948bd3',
        contentType: 'image/png',
        width: '0',
        height: '0',
        uploaded: true,
        originalUri: 'https://www.example.com/large.png',
      },
    ]);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '665',
      'content-type': 'application/json; charset=utf-8',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('returns 409 for a large html', async () => {
    nock('https://www.example.com')
      .get('/')
      .reply(200, 'x'.repeat(1024 ** 2 + 1));

    const result = await main(reqUrl('/'), { log: console });
    assert.strictEqual(result.status, 409);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: html source larger than 1MB',
    });
  });

  it('honors max html limit large html', async () => {
    nock('https://www.example.com')
      .get('/')
      .reply(200, 'x'.repeat(1024 ** 2 + 1));

    const result = await main(
      createRequest({
        limits: {
          maxHTMLSize: 2 * 1024 * 1024, // 2mb
        },
      }),
      {
        log: console,
        env: DUMMY_ENV,
      },
    );

    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-encoding': 'gzip',
      'content-length': '26',
      'content-type': 'application/json; charset=utf-8',
      'x-source-location': 'https://www.example.com/',
    });
  });

  it('returns 502 for a error response', async () => {
    nock('https://www.example.com')
      .get('/')
      .reply(500);

    const result = await main(reqUrl('/'), { log: console });
    assert.strictEqual(result.status, 502);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: 500',
      'x-severity': 'warn',
    });
  });

  it('returns 502 for a fetch error', async () => {
    nock('https://www.example.com')
      .get('/')
      .replyWithError(new Error('boom!'));

    const result = await main(reqUrl('/'), { log: console });
    assert.strictEqual(result.status, 502);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: boom!',
      'x-severity': 'warn',
    });
  });

  it('returns 504 when html fetch times out', async () => {
    nock('https://www.example.com')
      .get('/')
      .delay(100)
      .reply(404);

    const result = await main(reqUrl('/'), { log: console, env: { HTML_FETCH_TIMEOUT: '10' } });
    assert.strictEqual(result.status, 504);
    assert.strictEqual(await result.text(), '');
    assert.deepStrictEqual(result.headers.plain(), {
      'cache-control': 'no-store, private, must-revalidate',
      'content-type': 'text/plain; charset=utf-8',
      'x-error': 'error fetching resource at https://www.example.com/: timeout after 0.01s',
      'x-severity': 'warn',
    });
  });
});

describe('createImageFilter Tests', () => {
  const filter = createImageFilter([], 'owner', 'repo');

  it('excludes media images of the same site', () => {
    assert.strictEqual(filter('https://main--repo--owner.aem.page/media_123.png'), false);
    assert.strictEqual(filter('https://main--repo--owner.aem.live/media_123.png'), false);
  });

  it('includes other images', () => {
    assert.strictEqual(filter('https://www.example.com/media_123.png'), true);
  });

  it('falls back to the base filter for invalid urls', () => {
    assert.strictEqual(filter('not a url'), true);
  });
});
