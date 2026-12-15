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
import zlib from 'zlib';
import { promisify } from 'util';
import wrap from '@adobe/helix-shared-wrap';
import { helixStatus } from '@adobe/helix-status';
import bodyData from '@adobe/helix-shared-body-data';
import { toSISize } from '@adobe/helix-shared-string';
import {
  ConstraintsError, TooManyImagesError, ImageUploadError, html2md, imageFilterFromPrefixes,
} from '@adobe/helix-html2md';
import {
  Response,
  h1NoCache,
  timeoutSignal,
  AbortError,
} from '@adobe/fetch';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import { MediaHandler, SizeTooLargeException, maxSizeMediaFilter } from '@adobe/helix-mediahandler';
import { Storage } from '@adobe/helix-shared-storage';
import { createBackendFactory } from '@adobe/helix-shared-storage-s3';
import pkgJson from './package.cjs';
import { validateSVG } from './validate-svg.js';

/* c8 ignore next 7 */
export const { fetch } = h1NoCache();

const gzip = promisify(zlib.gzip);

const DEFAULT_MAX_IMAGE_SIZE = 20 * 1024 * 1024; // 20mb

const DEFAULT_MAX_SVG_SIZE = 40 * 1024;

const DEFAULT_MAX_HTML_SIZE = 1024 * 1024; // 1mb

function createUploadErrorMessage(errors) {
  if (errors.length === 1) {
    const e = errors[0];
    if (e.error instanceof SizeTooLargeException) {
      return `Image ${e.idx} exceeds allowed limit of ${toSISize(e.error.limit)}`;
    }
    return `Image ${e.idx} failed validation: ${e.error.message}`;
  }
  const errorImages = errors.map(({ idx }) => idx).sort((a, b) => a - b);
  // eslint-disable-next-line max-len
  const stlErrors = errors.map(({ error: err }) => err).filter((e) => e?.limit > 0);
  if (stlErrors.length === errorImages.length) {
    return `Images ${errorImages.slice(0, -1).join(', ')} and ${errorImages.at(-1)} exceed allowed limit of ${toSISize(stlErrors[0].limit)}`;
  }
  return `Images ${errorImages.slice(0, -1).join(', ')} and ${errorImages.at(-1)} have failed validation.`;
}

/**
 * Generates an error response
 * @param {string} message - error message
 * @param {number} status - error code.
 * @returns {Response} A response object.
 */
export function error(ctx, message, status = 500, severity = null) {
  const headers = {
    'Cache-Control': 'no-store, private, must-revalidate',
    'x-error': cleanupHeaderValue(message),
  };
  if (severity) {
    headers['x-severity'] = severity;
  }
  if (status >= 500) {
    ctx.log.error(message);
  } else {
    ctx.log.warn(message);
  }
  return new Response('', { status, headers });
}

/**
 * Creates a filter function to test if a given URL matches a set of img-src policies.
 *
 * @param {String} baseUrlStr
 * @param {String[]} imgSrcPolicy
 * @returns {(url: URL) => true|false}
 */
export function createImgSrcPolicy(baseUrlStr, imgSrcPolicy) {
  const baseUrl = new URL(baseUrlStr);
  const imgSrcPolicFilters = imgSrcPolicy.map((policyValue) => {
    // filter according to https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Content-Security-Policy/Sources
    if (policyValue === '*') {
      return () => true;
    }

    if (policyValue === 'self') {
      return (url) => baseUrl.host === url.host;
    }

    return (url) => {
      // omit the protocol check, as https:// is enforced earlier already
      // omit the pathname check, as we may not need it (yet)
      const protocolEndIdx = policyValue.indexOf('://');
      let host = protocolEndIdx < 0 ? policyValue : policyValue.substring(protocolEndIdx + 3);
      const slashIdx = host.indexOf('/');
      if (slashIdx >= 0) {
        host = host.substring(0, slashIdx);
      }

      if (host.startsWith('*')) {
        // allow subdomain
        const dotIdx = url.host.indexOf('.');
        return dotIdx > 0 && url.host.substring(dotIdx) === host.substring(1);
      } else {
        return url.host === host;
      }
    };
  });

  return (url) => imgSrcPolicFilters.some((f) => f(url));
}

/**
 * Creates an image filter for excluding external and media images from processing.
 * @param {string[]} ext lists of external image url prefixes to exclude
 * @param {string} org org
 * @param {string} site site
 * @return {(function(*): (boolean|boolean))|*}
 */
export function createImageFilter(ext, org, site) {
  const baseFilter = imageFilterFromPrefixes(ext);
  const prevSuffix = `--${site}--${org}.aem.page`;
  const liveSuffix = `--${site}--${org}.aem.live`;
  return (href) => {
    try { // check if url is on the same site
      const { hostname, pathname } = new URL(href);
      if (hostname.endsWith(prevSuffix) || hostname.endsWith(liveSuffix)) {
        if (pathname.split('/').pop().startsWith('media_')) {
          return false;
        }
      }
    } catch {
      // ignore
    }
    return baseFilter(href);
  };
}

/**
 * This is the main function
 * @param {Request} request the request object (see fetch api)
 * @param {UniversalContext} ctx the context of the universal serverless function
 * @returns {Response} a response
 */
async function run(request, ctx) {
  const { log } = ctx;
  const {
    sourceUrl, site, org, contentBusId,
    mediaBucket,
  } = ctx.data;
  ctx.attributes = {};

  // resolve url via fstab
  if (!sourceUrl || !site || !org || !contentBusId) {
    return error(ctx, 'sourceUrl, site, org and contentBusID parameters are required.', 400);
  }

  const reqHeaders = {};
  const auth = request.headers.get('authorization');
  if (auth) {
    reqHeaders.authorization = auth;
  }

  const sourceLocation = request.headers.get('x-content-source-location');
  if (sourceLocation) {
    reqHeaders['x-content-source-location'] = sourceLocation;
  }

  let html;
  let res;
  // limit response time of content provider (default 10s)
  const htmlFetchTimeout = Number.parseInt(ctx.env?.HTML_FETCH_TIMEOUT, 10) || 10_000;
  const signal = timeoutSignal(htmlFetchTimeout);
  try {
    res = await fetch(sourceUrl, {
      headers: reqHeaders,
      signal,
    });
    html = await res.text();
    if (!res.ok) {
      const { status } = res;
      if (status >= 400 && status < 500) {
        switch (status) {
          case 401:
            return error(ctx, `not authenticated to access resource: ${sourceUrl}`, status);
          case 403:
            // return a 404 so that for a html2md overlay we fallback to the primary content source
            return error(ctx, `not authorized to access resource: ${sourceUrl}`, 404);
          case 404:
            return error(ctx, `resource not found: ${sourceUrl}`, status);
          default:
            return error(ctx, `error fetching resource at ${sourceUrl}`, status);
        }
      } else {
        // propagate other errors as 502
        return error(ctx, `error fetching resource at ${sourceUrl}: ${status}`, 502, 'warn');
      }
    }
    const maxHTMLSize = ctx.data.limits?.maxHTMLSize
      ? parseInt(ctx.data.limits.maxHTMLSize, 10)
      : DEFAULT_MAX_HTML_SIZE;

    // limit response size of content provider to 1mb
    if (html.length > maxHTMLSize) {
      return error(ctx, `error fetching resource at ${sourceUrl}: html source larger than ${toSISize(maxHTMLSize, 0)}`, 409);
    }
  } catch (e) {
    if (e instanceof AbortError) {
      return error(ctx, `error fetching resource at ${sourceUrl}: timeout after ${htmlFetchTimeout / 1000}s`, 504, 'warn');
    }
    return error(ctx, `error fetching resource at ${sourceUrl}: ${e.message}`, 502, 'warn');
  } finally {
    signal.clear();
  }

  const maxSize = ctx.data.limits?.maxImageSize
    ? parseInt(ctx.data.limits.maxImageSize, 10)
    : DEFAULT_MAX_IMAGE_SIZE;

  const maxSVGSize = ctx.data.limits?.maxSVGSize
    ? parseInt(ctx.data.limits.maxSVGSize, 10)
    : DEFAULT_MAX_SVG_SIZE;

  const contentFilter = async (blob) => {
    if (blob.data) {
      await validateSVG(ctx, blob.data, maxSVGSize);
    }
    return true;
  };

  const sizeFilter = maxSizeMediaFilter(maxSize);

  const resourceFilter = async (blob) => {
    const ct = blob.contentType /* c8 ignore next */ || '';
    if (!ct.startsWith('image/')) {
      return false;
    }
    // check size (throws is limit exceeded)
    await sizeFilter(blob);
    if (ct.startsWith('image/svg+xml')) {
      // return the content filter for svg
      return contentFilter;
    }
    return true;
  };

  const imgSrc = res.headers.get('x-html2md-img-src')?.split(/\s+/) || [];
  if (imgSrc.indexOf('self') < 0) {
    imgSrc.push('self');
  }
  const imgSrcPolicy = createImgSrcPolicy(sourceUrl, imgSrc);
  const {
    MEDIAHANDLER_NOCACHE: noCache,
    MEDIAHANDLER_DISABLE_EXPECT_CONTINUE: disableExpectContinueHeader,
    CLOUDFLARE_ACCOUNT_ID: r2AccountId,
    CLOUDFLARE_R2_ACCESS_KEY_ID: r2AccessKeyId,
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: r2SecretAccessKey,
  } = ctx.env;

  const storage = new Storage({
    log,
    backendFactory: createBackendFactory({
      r2AccountId,
      r2SecretAccessKey,
      r2AccessKeyId,
      disableR2: !r2AccountId,
    }),
  });
  const storageBucket = storage.bucket(mediaBucket || 'helix-media-bus');
  const mediaHandler = new MediaHandler({
    storageBucket,
    owner: org,
    repo: site,
    ref: 'main',
    contentBusId,
    log,
    auth: (src) => (imgSrcPolicy(src) ? auth : undefined),
    filter: resourceFilter,
    blobAgent: `html2md-${pkgJson.version}`,
    noCache,
    // limit image fetches to 5s
    fetchTimeout: Number.parseInt(ctx.env?.MEDIA_FETCH_TIMEOUT, 10) || 5_000,
    forceHttp1: true,
    disableExpectContinueHeader,
  });

  try {
    const md = await html2md(html, {
      mediaHandler,
      log,
      url: sourceUrl,
      org,
      site,
      unspreadLists: !!ctx.data.features?.unspreadLists,
      imageFilter: createImageFilter(ctx.data.features?.externalImageUrlPrefixes || [], org, site),
      maxImages: ctx.data.limits?.maxImages,
      maxMetadataSize: ctx.data.limits?.maxMetadataSize,
    });

    const responseBody = JSON.stringify({
      markdown: md,
      media: mediaHandler.getUploadedImages(),
    });

    const zipped = await gzip(responseBody);
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(responseBody),
      'cache-control': 'no-store, private, must-revalidate',
      'x-source-location': cleanupHeaderValue(sourceUrl),
      'content-encoding': 'gzip',
    };

    const lastMod = res.headers.get('last-modified');
    if (lastMod) {
      headers['last-modified'] = lastMod;
    }

    return new Response(zipped, {
      status: 200,
      headers,
    });
  } catch (e) {
    if (e instanceof TooManyImagesError) {
      return error(ctx, `error fetching resource at ${sourceUrl}: ${e.message}`, 409);
    }
    if (e instanceof ConstraintsError) {
      return error(ctx, `error fetching resource at ${sourceUrl}: ${e.message}`, 400);
    }
    if (e instanceof ImageUploadError) {
      const message = createUploadErrorMessage(e.errors);
      return error(ctx, `error fetching resource at ${sourceUrl}: ${message}`, 409);
    }
    /* c8 ignore next 3 */
    log.debug(e.stack);
    return error(ctx, `error fetching resource at ${sourceUrl}: ${e.message}`, 500);
  } finally {
    await mediaHandler.fetchContext.reset();
  }
}

export const main = wrap(run)
  .with(bodyData)
  .with(helixStatus);
