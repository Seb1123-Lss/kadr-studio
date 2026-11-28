"""Compatibility for earlier integrations. All generation takes place on this computer."""

LOCAL_ONLY = "Studio korzysta wyłącznie z bezpłatnych generatorów lokalnych."


def require_local(params):
    if params.get("provider", "local") != "local":
        raise ValueError(LOCAL_ONLY)


def providers():
    return {}


def quote(op, params, inputs):
    raise ValueError(LOCAL_ONLY)


def authorize(op, params, inputs):
    raise ValueError(LOCAL_ONLY)


def run(op, params, files, out, progress):
    raise ValueError(LOCAL_ONLY)
