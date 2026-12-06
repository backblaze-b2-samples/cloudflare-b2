//
// Proxy Backblaze S3 compatible API requests, sending notifications to a webhook
//
// Adapted from https://github.com/obezuk/worker-signed-s3-template
//
import { AwsClient } from 'aws4fetch'

// Backblaze B2 FREE accounts allow only 2,500 Class B transactions per day.
// Every signed GET/HEAD that reaches B2 spends one transaction, so this Worker
// is deliberately built to make at most ONE B2 call per cold cache miss:
//   - Workers Cache (see wrangler.toml) serves repeat requests at the edge.
//   - Range is stripped upstream: a 206 response is uncacheable, and the old
//     retry loop could spend up to 3 Class B calls for a single file.
//   - Concurrent misses for the same object share one in-flight B2 fetch.
// If a day has more than ~2,500 distinct cold objects across BOTH workers,
// the free-account cap will still be reached. Pre-warm hot URLs, or move to
// R2 / a paid B2 account if that becomes unavoidable.
const B2_DAILY_CLASS_B_FREE_LIMIT = 2500;

// B2 uploads already set this; we also enforce it on successful responses so
// Workers Cache can never leave a file uncacheable because of metadata drift.
const EDGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

// De-duplicate cold misses inside one isolate. Workers Cache handles ordinary
// hits; this only prevents parallel requests arriving before the first cached
// response is stored from each opening their own B2 connection.
const inFlightMisses = new Map();

const UNSIGNABLE_HEADERS = [
    // These headers appear in the request, but are never passed upstream
    'x-forwarded-proto',
    'x-real-ip',
    // We can't include accept-encoding in the signature because Cloudflare
    // sets the incoming accept-encoding header to "gzip, br", then modifies
    // the outgoing request to set accept-encoding to "gzip".
    // Not cool, Cloudflare!
    'accept-encoding',
    // Conditional headers are not consistently passed upstream
    'if-match',
    'if-modified-since',
    'if-none-match',
    'if-range',
    'if-unmodified-since',
    // Workers Cache slices cached full 200 responses for Range clients.
    // Forwarding Range would return an uncacheable 206 and spend extra Class B
    // transactions, which is unacceptable on a 2,500/day free account.
    'range',
    // Never forward caller credentials to B2; they can also trigger cache bypass.
    'authorization',
    'cookie',
];

// URL needs colon suffix on protocol, and port as a string
const HTTPS_PROTOCOL = "https:";
const HTTPS_PORT = "443";

// How many times to retry a range request where the response is missing content-range
// const RANGE_RETRY_ATTEMPTS = 3;

// Filter out cf-* and any other headers we don't want to include in the signature
function filterHeaders(headers, env) {
    // Suppress irrelevant IntelliJ warning
    // noinspection JSCheckFunctionSignatures
    return new Headers(Array.from(headers.entries())
        .filter(pair => !(
            UNSIGNABLE_HEADERS.includes(pair[0])
            || pair[0].startsWith('cf-')
            || ('ALLOWED_HEADERS' in env && !env['ALLOWED_HEADERS'].includes(pair[0]))
        ))
    );
}

// function createHeadResponse(response) {
//     return new Response(null, {
//         headers: response.headers,
//         status: response.status,
//         statusText: response.statusText
//     });
// }

function isListBucketRequest(env, path) {
    const pathSegments = path.split('/');

    return (env['BUCKET_NAME'] === "$path" && pathSegments.length < 2) // https://endpoint/bucket-name/
        || (env['BUCKET_NAME'] !== "$path" && path.length === 0); // https://bucket-name.endpoint/ or https://endpoint/
}

// One cold miss = one signed GET to B2. Buffer the response once so every
// waiter can build its own Response without consuming a shared stream.
async function fetchB2Once(signedRequest, dedupeKey) {
    let pending = inFlightMisses.get(dedupeKey);

    if (!pending) {
        pending = (async () => {
            const response = await fetch(signedRequest);
            const body = response.ok
                ? await response.arrayBuffer()
                : await response.text();

            return {
                status: response.status,
                statusText: response.statusText,
                headers: new Headers(response.headers),
                body,
            };
        })().finally(() => {
            inFlightMisses.delete(dedupeKey);
        });

        inFlightMisses.set(dedupeKey, pending);
    }

    return pending;
}

function buildResponse(result, requestMethod, bucketName) {
    const headers = result.headers;
    headers.delete('Set-Cookie');

    if (result.status >= 200 && result.status < 300) {
        headers.set('Cache-Control', EDGE_CACHE_CONTROL);
        headers.set('Cache-Tag', `b2-image, ${bucketName}`);
        headers.set('X-B2-Class-B-Budget', `${B2_DAILY_CLASS_B_FREE_LIMIT}/day (account-wide, free tier)`);
        headers.set('X-B2-Origin-Fetched-At', new Date().toISOString());
    } else {
        // Do not cache 404/403/cap-exceeded responses; a cached error would
        // keep users broken even after the UTC daily cap resets.
        headers.set('Cache-Control', 'no-store');
    }

    if (requestMethod === 'HEAD') {
        return new Response(null, {
            status: result.status,
            statusText: result.statusText,
            headers,
        });
    }

    return new Response(result.body, {
        status: result.status,
        statusText: result.statusText,
        headers,
    });
}

// Supress IntelliJ's "unused default export" warning
// noinspection JSUnusedGlobalSymbols
export default {
    async fetch(request, env) {
        // Only allow GET and HEAD methods
        if (!['GET', 'HEAD'].includes(request.method)){
            return new Response(null, {
                status: 405,
                statusText: "Method Not Allowed"
            });
        }

        const url = new URL(request.url);

        // Incoming protocol and port is taken from the worker's environment.
        // Local dev mode uses plain http on 8787, and it's possible to deploy
        // a worker on plain http. B2 only supports https on 443
        url.protocol = HTTPS_PROTOCOL;
        url.port = HTTPS_PORT;

        // Remove leading slashes from path
        let path = url.pathname.replace(/^\//, '');
        // Remove trailing slashes
        path = path.replace(/\/$/, '');

        // Reject list bucket requests unless configuration allows it
        if (isListBucketRequest(env, path) && String(env['ALLOW_LIST_BUCKET']) !== "true") {
            return new Response(null, {
                status: 404,
                statusText: "Not Found"
            });
        }

        // Set RCLONE_DOWNLOAD to "true" to use rclone with --b2-download-url
        // See https://rclone.org/b2/#b2-download-url
        const rcloneDownload = String(env["RCLONE_DOWNLOAD"]) === 'true';

        // Set upstream target hostname.
        switch (env['BUCKET_NAME']) {
            case "$path":
                // Bucket name is initial segment of URL path
                url.hostname = env['B2_ENDPOINT'];
                break;
            case "$host":
                // Bucket name is initial subdomain of the incoming hostname
                url.hostname = url.hostname.split('.')[0] + '.' + env['B2_ENDPOINT'];
                break;
            default:
                // Bucket name is specified in the BUCKET_NAME variable
                url.hostname = env['BUCKET_NAME'] + "." + env['B2_ENDPOINT'];
                break;
        }

        // Certain headers, such as x-real-ip, appear in the incoming request but
        // are removed from the outgoing request. If they are in the outgoing
        // signed headers, B2 can't validate the signature.
        const headers = filterHeaders(request.headers, env);

        // Create an S3 API client that can sign the outgoing request
        const client = new AwsClient({
            "accessKeyId": env['B2_APPLICATION_KEY_ID'],
            "secretAccessKey": env['B2_APPLICATION_KEY'],
            "service": "s3",
        });

        // Save the request method, so we can process responses for HEAD requests appropriately
        const requestMethod = request.method;

        if (rcloneDownload) {
            if (env['BUCKET_NAME'] === "$path") {
                // Remove leading file/ prefix from the path
                url.pathname = path.replace(/^file\//, "");
            } else {
                // Remove leading file/{bucket_name}/ prefix from the path 
                url.pathname = path.replace(/^file\/[^/]+\//, "");
            }            
        }

        // // Sign the outgoing request
        // //
        // // For HEAD requests Cloudflare appears to change the method on the outgoing request to GET (#18), which
        // // breaks the signature, resulting in a 403. So, change all HEADs to GETs. This is not too inefficient,
        // // since we won't read the body of the response if the original request was a HEAD.

        // Always sign a full GET. Workers Cache handles Range slicing and HEAD
        // responses, so the Worker never needs a second upstream request.
        const signedRequest = await client.sign(url.toString(), {
            method: 'GET',
            headers: headers
        });

        const result = await fetchB2Once(signedRequest, path);

        return buildResponse(result, requestMethod, env['BUCKET_NAME']);

        // // For large files, Cloudflare will return the entire file, rather than the requested range
        // // So, if there is a range header in the request, check that the response contains the
        // // content-range header. If not, abort the request and try again.
        // // See https://community.cloudflare.com/t/cloudflare-worker-fetch-ignores-byte-request-range-on-initial-request/395047/4
        // if (signedRequest.headers.has("range")) {
        //     let attempts = RANGE_RETRY_ATTEMPTS;
        //     let response;
        //     do {
        //         let controller = new AbortController();
        //         response = await fetch(signedRequest.url, {
        //             method: signedRequest.method,
        //             headers: signedRequest.headers,
        //             signal: controller.signal,
        //         });
        //         if (response.headers.has("content-range")) {
        //             // Only log if it didn't work first time
        //             if (attempts < RANGE_RETRY_ATTEMPTS) {
        //                 console.log(`Retry for ${signedRequest.url} succeeded - response has content-range header`);
        //             }
        //             // Break out of loop and return the response
        //             break;
        //         } else if (response.ok) {
        //             attempts -= 1;
        //             console.error(`Range header in request for ${signedRequest.url} but no content-range header in response. Will retry ${attempts} more times`);
        //             // Do not abort on the last attempt, as we want to return the response
        //             if (attempts > 0) {
        //                 controller.abort();
        //             }
        //         } else {
        //             // Response is not ok, so don't retry
        //             break;
        //         }
        //     } while (attempts > 0);

        //     if (attempts <= 0) {
        //         console.error(`Tried range request for ${signedRequest.url} ${RANGE_RETRY_ATTEMPTS} times, but no content-range in response.`);
        //     }

        //     if (requestMethod === 'HEAD') {
        //         // Original request was HEAD, so return a new Response without a body
        //         return createHeadResponse(response);
        //     }

        //     // Return whatever response we have rather than an error response
        //     // This response cannot be aborted, otherwise it will raise an exception
        //     return response;
        // }

        // // Send the signed request to B2
        // const fetchPromise = fetch(signedRequest);

        // if (requestMethod === 'HEAD') {
        //     const response = await fetchPromise;
        //     // Original request was HEAD, so return a new Response without a body
        //     return createHeadResponse(response);
        // }

        // // Return the upstream response unchanged
        // return fetchPromise;
    },
    
};
