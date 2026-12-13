// DSKit - support library of C++ generated from TypeScript by DSKit's compiler (compiler/compiler.ts):
// the language half, without any engine. An engine runtime adds its objects / handles on top and
// configures the compiler's runtime names (configureRuntime) to its namespace, which pulls these in
// (`namespace myengine { using namespace ::dsk; }` + the same for `rt`); the cast / object members
// and the string macro keep their DSKit names (`dskCast_`, `dskObject_`, `DSK_STR`).
//
// TypeScript values whose semantics C++ has no direct equivalent for:
//   - `string`  -> dsk::String: immutable, reference counted; literals point to static storage (no
//                  allocation), concatenation / template strings / number formatting allocate once
//                  per expression (dsk::cat). Native storage uses UTF-8 (WTF-8 for lone surrogates);
//                  generated JS string operations use UTF-16 code units.
//   - `T[]`     -> dsk::Array<T>: reference semantics like JS arrays (assigning shares the array).
//   - `Map` / `Set` -> dsk::Map / dsk::Set: insertion-ordered, reference semantics.
//   - functions -> dsk::Function<R(A...)>; closures capture by value.
//   - classes   -> dsk::Ref<T>: reference counted; cycles leak (no GC).
// Forked from PiaEngine's PiaNative script.h (com.pia.3ds), which still has its own copy.
#pragma once
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <functional>
#include <initializer_list>
#include <memory>
#include <string>
#include <tuple>
#include <type_traits>
#include <unordered_map>
#include <utility>
#include <variant>
#include <vector>
#include "jsdate.h"
#include "jslib.h"

namespace dsk {

// ---------------------------------------------------------------- reference counting

// Base of every object generated code holds by reference (MonoBehaviours, plain script classes,
// arrays / maps / strings' storage, coroutine frames). Not thread-safe (the game is single-threaded).
// A destroyed component stays in memory while a Ref holds it; Refs to it compare equal to nullptr
// (Unity's "fake null"): the runtime marks it dead (`_setRefDead`) when it destroys the component.
class RefObject {
public:
    RefObject() = default;
    RefObject(const RefObject&) = delete;
    RefObject& operator=(const RefObject&) = delete;
    virtual ~RefObject() = default;
    void retain() { bits_ += kOneRef; }
    void release() {
        bits_ -= kOneRef;
        if (bits_ < kOneRef && !(bits_ & kConstructing)) delete this;  // count <= 0 and not under construction
    }
    int32_t refCount() const { return bits_ >> 2; }
    bool refDead() const { return (bits_ & kDead) != 0; }
    void _setRefDead() { bits_ |= kDead; }
    // Generated classes are "under construction" from their first member until their creator owns
    // them (makeNew / the runtime's script creation): a constructor passing `this` around (temporary
    // Refs back to 0) must not delete the object.
    void _constructed() { bits_ &= ~kConstructing; }
    struct ConstructGuard {
        explicit ConstructGuard(RefObject* o) { o->bits_ |= kConstructing; }
    };

private:
    // the count in bits 2..31 (retain / release add / subtract 4), the dead / constructing flags in bits 0 / 1: one word,
    // so the object is vptr + 4 bytes and a subclass's first 4-byte member follows without padding
    enum : int32_t { kDead = 1, kConstructing = 2, kOneRef = 4 };
    int32_t bits_ = 0;
};

// Intrusive strong reference (`dsk::Ref<Enemy>`): `->`, `if (r)`, `r == nullptr` (true for a
// destroyed component), identity comparison.
template <class T>
class Ref {
public:
    Ref() = default;
    Ref(std::nullptr_t) {}
    Ref(T* p) : p_(p) {
        if (p_) p_->retain();
    }
    Ref(const Ref& o) : p_(o.p_) {
        if (p_) p_->retain();
    }
    Ref(Ref&& o) noexcept : p_(o.p_) { o.p_ = nullptr; }
    template <class U, class = std::enable_if_t<std::is_convertible<U*, T*>::value>>
    Ref(const Ref<U>& o) : p_(o.get()) {
        if (p_) p_->retain();
    }
    ~Ref() {
        if (p_) p_->release();
    }
    Ref& operator=(const Ref& o) {
        T* old = p_;
        p_ = o.p_;
        if (p_) p_->retain();
        if (old) old->release();
        return *this;
    }
    Ref& operator=(Ref&& o) noexcept {
        if (this != &o) {
            T* old = p_;
            p_ = o.p_;
            o.p_ = nullptr;
            if (old) old->release();
        }
        return *this;
    }
    Ref& operator=(std::nullptr_t) {
        T* old = p_;
        p_ = nullptr;
        if (old) old->release();
        return *this;
    }
    T* get() const { return p_; }
    T* operator->() const { return p_; }
    T& operator*() const { return *p_; }
    bool alive() const { return p_ && !p_->refDead(); }
    explicit operator bool() const { return alive(); }
    bool operator==(std::nullptr_t) const { return !alive(); }
    bool operator!=(std::nullptr_t) const { return alive(); }
    template <class U> bool operator==(const Ref<U>& o) const { return (const void*)p_ == (const void*)o.get(); }
    template <class U> bool operator!=(const Ref<U>& o) const { return (const void*)p_ != (const void*)o.get(); }
    bool operator==(const T* o) const { return p_ == o; }
    bool operator!=(const T* o) const { return p_ != o; }

private:
    T* p_ = nullptr;
};
template <class T, class... A> Ref<T> makeRef(A&&... a) { return Ref<T>(new T(static_cast<A&&>(a)...)); }
// `new T(...)` of generated code: ends the construction guard, then the Ref owns it
template <class T> Ref<T> adoptNew(T* p) {
    p->_constructed();
    return Ref<T>(p);
}

namespace rt { inline bool isNaNBits(float v); }

// One number or one statically known object type, with no heap allocation of its own.
template <class T>
class NumberUnion {
    std::variant<std::nullptr_t, float, T> value_;
public:
    NumberUnion() = default;
    explicit NumberUnion(float n) : value_(n) {}
    explicit NumberUnion(const T& object) : value_(object) {}
    bool isNumber() const { return value_.index() == 1; }
    bool isObject() const { return value_.index() == 2 && !(*this == nullptr); }
    float number() const { const auto* n = std::get_if<float>(&value_); return n ? *n : NAN; }
    T& object() { return std::get<T>(value_); }
    const T& object() const { return std::get<T>(value_); }
    bool operator==(std::nullptr_t) const {
        if constexpr (std::is_constructible_v<T, std::nullptr_t>) {
            if (const T* p = std::get_if<T>(&value_)) return *p == nullptr;
        }
        return value_.index() == 0;
    }
    explicit operator bool() const {
        if (isNumber()) { const float n = number(); return n != 0 && !rt::isNaNBits(n); }
        return isObject();
    }
    bool operator==(float n) const { return isNumber() && number() == n; }
    bool operator==(const T& o) const { return isObject() && object() == o; }
    bool operator==(const NumberUnion& o) const {
        if (*this == nullptr) return o == nullptr;
        if (isNumber()) return o == number();
        return o == object();
    }
};

// ---------------------------------------------------------------- String

class String {
public:
    String() = default;  // null
    String(std::nullptr_t) {}
    String(const char* s) { if (s) assign(s, (int32_t)strlen(s)); }  // copies
    String(const char* s, int32_t n) { assign(s, n); }               // copies
    String(const std::string& s) { assign(s.data(), (int32_t)s.size()); }
    // a literal: points to static storage, no copy
    static String lit(const char* s, int32_t n) {
        String r;
        r.s_ = s;
        r.n_ = n;
        return r;
    }
    String(const String& o) : s_(o.s_), h_(o.h_), n_(o.n_) { if (h_) h_->refs++; }
    String(String&& o) noexcept : s_(o.s_), h_(o.h_), n_(o.n_) { o.s_ = nullptr; o.h_ = nullptr; o.n_ = 0; }
    ~String() { drop(); }
    String& operator=(const String& o) {
        if (o.h_) o.h_->refs++;
        drop();
        s_ = o.s_; h_ = o.h_; n_ = o.n_;
        return *this;
    }
    String& operator=(String&& o) noexcept {
        if (this != &o) {
            drop();
            s_ = o.s_; h_ = o.h_; n_ = o.n_;
            o.s_ = nullptr; o.h_ = nullptr; o.n_ = 0;
        }
        return *this;
    }
    String& operator=(std::nullptr_t) { drop(); s_ = nullptr; h_ = nullptr; n_ = 0; return *this; }

    const char* c_str() const { return s_ ? s_ : ""; }
    const char* data() const { return c_str(); }
    int32_t length() const { return n_; }
    bool isNull() const { return s_ == nullptr; }
    // JS truthiness: null and "" are false
    explicit operator bool() const { return n_ > 0; }
    bool operator==(std::nullptr_t) const { return s_ == nullptr; }
    bool operator!=(std::nullptr_t) const { return s_ != nullptr; }
    bool operator==(const String& o) const {
        if (s_ == o.s_) return true;
        if (!s_ || !o.s_ || n_ != o.n_) return false;
        return memcmp(s_, o.s_, (size_t)n_) == 0;
    }
    bool operator!=(const String& o) const { return !(*this == o); }
    bool operator==(const char* o) const { return o && (int32_t)strlen(o) == n_ && memcmp(c_str(), o, (size_t)n_) == 0; }
    bool operator!=(const char* o) const { return !(*this == o); }
    int compare(const String& o) const;
    bool operator<(const String& o) const { return compare(o) < 0; }
    bool operator>(const String& o) const { return compare(o) > 0; }
    bool operator<=(const String& o) const { return compare(o) <= 0; }
    bool operator>=(const String& o) const { return compare(o) >= 0; }
    uint32_t hash() const;

    // JS String methods (byte based)
    String charAt(int32_t i) const;
    int32_t charCodeAt(int32_t i) const { return i >= 0 && i < n_ ? (int32_t)(unsigned char)s_[i] : -1; }
    int32_t indexOf(const String& s, int32_t from = 0) const;
    int32_t lastIndexOf(const String& s) const;
    bool includes(const String& s) const { return indexOf(s) >= 0; }
    bool startsWith(const String& s) const { return s.n_ <= n_ && memcmp(c_str(), s.c_str(), (size_t)s.n_) == 0; }
    bool endsWith(const String& s) const { return s.n_ <= n_ && memcmp(c_str() + n_ - s.n_, s.c_str(), (size_t)s.n_) == 0; }
    String substring(int32_t a, int32_t b = INT_MAX) const;
    String slice(int32_t a, int32_t b = INT_MAX) const;
    String toUpperCase() const;
    String toLowerCase() const;
    String trim() const;
    String trimStart() const { int32_t a, b; jslib::trimRange(c_str(), n_, true, false, a, b); return String(c_str() + a, b - a); }
    String trimEnd() const { int32_t a, b; jslib::trimRange(c_str(), n_, false, true, a, b); return String(c_str(), b); }
    String replace(const String& from, const String& to) const;     // first occurrence (JS with a string pattern)
    String replaceAll(const String& from, const String& to) const;
    String padStart(int32_t n, const String& pad = String::lit(" ", 1)) const;
    String padEnd(int32_t n, const String& pad = String::lit(" ", 1)) const;
    String repeat(int32_t n) const;
    String concat(const String& o) const;

    int32_t jsLength(int32_t end = INT_MAX) const;
    int32_t jsByteOffset(int32_t index) const;
    String jsCharAt(int32_t i, bool empty = true) const;
    String jsAt(int32_t i) const { return jsCharAt(i < 0 ? jsLength() + i : i, false); }
    float jsCharCodeAt(int32_t i) const;
    int32_t jsIndexOf(const String& needle, int32_t from = 0) const;
    int32_t jsLastIndexOf(const String& needle, int32_t from = INT_MAX) const;
    bool jsStartsWith(const String& needle, int32_t from = 0) const;
    bool jsEndsWith(const String& needle, int32_t end = INT_MAX) const;
    String jsSubstring(int32_t a = 0, int32_t b = INT_MAX) const;
    String jsSlice(int32_t a = 0, int32_t b = INT_MAX) const;
    String jsPad(int32_t n, const String& pad, bool start) const;
    int32_t nextCodePoint(int32_t byte) const;
    std::u16string utf16() const;
    static String fromUtf16(const char16_t* text, size_t length);

private:
    struct Heap {
        int32_t refs;
        char data[1];
    };
    const char* s_ = nullptr;
    Heap* h_ = nullptr;
    int32_t n_ = 0;
    void assign(const char* s, int32_t n);
    void drop() {
        if (h_ && --h_->refs == 0) ::operator delete(h_);
        h_ = nullptr;
    }
    friend class StrBuf;
};
#define DSK_STR(s) ::dsk::String::lit(s, (int32_t)(sizeof(s) - 1))

// Builds a string from pieces with one allocation at the end (template strings, `a + b + c`).
class StrBuf {
public:
    StrBuf() = default;
    StrBuf(const StrBuf&) = delete;
    ~StrBuf() { if (heap_) ::operator delete(heap_); }
    void append(const char* s, int32_t n);
    void append(const char* s) { append(s, (int32_t)strlen(s)); }
    String str() const { return String(buf(), n_); }
    const char* buf() const { return heap_ ? heap_ : local_; }
    int32_t size() const { return n_; }

private:
    char local_[192];
    char* heap_ = nullptr;
    int32_t n_ = 0, cap_ = (int32_t)sizeof(local_);
};

// JS number -> string (Number.prototype.toString): the shortest digits that read back as the same
// float, then JS's layout (integers without ".0", exponent form beyond 1e21 / below 1e-6).
int32_t formatNumber(double v, char* out, bool isFloat = true);  // out: 32 bytes
String numberToString(float v);
String intToString(int32_t v);
String toFixed(float v, int32_t digits);

template <class T> class Array;
template <class I> class IRef;

class Date;
namespace rt {
inline void appendTo(StrBuf& b, const String& s) { if (s == nullptr) b.append("null"); else b.append(s.c_str(), s.length()); }  // `${null}` = "null"
inline void appendTo(StrBuf& b, const char* s) { b.append(s ? s : "null"); }
inline void appendTo(StrBuf& b, const std::string& s) { b.append(s.data(), (int32_t)s.size()); }
inline void appendTo(StrBuf& b, float v) { char t[32]; int32_t n = formatNumber(v, t); b.append(t, n); }
inline void appendTo(StrBuf& b, double v) { char t[32]; int32_t n = formatNumber(v, t, false); b.append(t, n); }
void appendInt(StrBuf& b, long v);
// every integer type (int32_t is `long` on devkitARM, `int` on PCs)
template <class I, std::enable_if_t<std::is_integral<I>::value && !std::is_same<I, bool>::value, int> = 0>
void appendTo(StrBuf& b, I v) { appendInt(b, (long)v); }
void appendTo(StrBuf& b, const Date& d);  // (defined with Date)
inline void appendTo(StrBuf& b, bool v) { b.append(v ? "true" : "false"); }
inline void appendTo(StrBuf& b, std::nullptr_t) { b.append("null"); }
// Engine types: a `dskAppend(StrBuf&, const T&)` found by argument-dependent lookup in the type's namespace
// (values: "(1.00, 2.00)", handles: their name...) and, for objects, a member `void dskDescribe_(StrBuf&) const`.
template <class T> auto appendTo(StrBuf& b, const T& v) -> decltype(dskAppend(b, v), void()) { dskAppend(b, v); }
template <class T, class = void> struct HasDescribe : std::false_type {};
template <class T> struct HasDescribe<T, decltype(std::declval<const T&>().dskDescribe_(std::declval<StrBuf&>()), void())> : std::true_type {};
template <class T> void appendTo(StrBuf& b, const Ref<T>& r) {
    if (!r) b.append("null");
    else if constexpr (HasDescribe<T>::value) r->dskDescribe_(b);
    else b.append("[object Object]");
}
template <class T> void appendTo(StrBuf& b, const IRef<T>& r) { b.append(r ? "[object Object]" : "null"); }
template <class T> void appendTo(StrBuf& b, const Array<T>& a);
template <class E, class = std::enable_if_t<std::is_enum<E>::value>> void appendTo(StrBuf& b, E e) { appendTo(b, (int32_t)e); }
}  // namespace rt

// cat(a, b, c...) -> one String (JS `a + b + c` where one side is a string, template literals)
template <class... A> String cat(const A&... a) {
    StrBuf b;
    (rt::appendTo(b, a), ...);
    return b.str();
}
template <class T> String toString(const T& v) { return cat(v); }
inline String toString(const String& s) { return s; }

// ---------------------------------------------------------------- Function

// A JS function value: reference counted, so copies share one identity like JS function objects
// (`ev.removeListener(f)` finds the `f` given to addListener). A bound method (`this.onHit`, made
// by the compiler) also compares equal to another binding of the same method on the same object.
template <class Sig> class Function;
template <class T> struct IsFunctionValue : std::false_type {};
template <class S> struct IsFunctionValue<Function<S>> : std::true_type {};
// How many leading parameters of A... a callable takes (JS lets a function declare fewer than it is
// called with): N when it takes them all, else the largest prefix, -1 when none fits.
template <class D, class Tup, class Seq> struct PrefixInvocable;
template <class D, class Tup, size_t... I>
struct PrefixInvocable<D, Tup, std::index_sequence<I...>> : std::is_invocable<D&, std::tuple_element_t<I, Tup>&...> {};
template <class D, size_t N, class... A> constexpr int prefixArity() {
    if constexpr (PrefixInvocable<D, std::tuple<A...>, std::make_index_sequence<N>>::value) return int(N);
    else if constexpr (N == 0) return -1;
    else return prefixArity<D, N - 1, A...>();
}
template <class R, class... A>
class Function<R(A...)> {
    template <class> friend class Function;
    struct Obj : RefObject {
        const void* key0 = nullptr;  // bound methods: the object and a hash of the method
        uint32_t key1 = 0;
        virtual R call(A... a) = 0;
    };
    template <class F> struct Impl final : Obj {
        F f;
        explicit Impl(F&& x) : f(static_cast<F&&>(x)) {}
        R call(A... a) override {
            if constexpr (std::is_void<R>::value) f(static_cast<A&&>(a)...);
            else return f(static_cast<A&&>(a)...);
        }
    };

public:
    Function() = default;
    Function(std::nullptr_t) {}
    template <class F, class D = std::decay_t<F>,
              class = std::enable_if_t<!IsFunctionValue<D>::value && !std::is_same<D, std::nullptr_t>::value &&
                                       (std::is_void<R>::value ? prefixArity<D, sizeof...(A), A...>() >= 0 : std::is_invocable_r<R, D&, A...>::value)>>
    Function(F&& f) {
        constexpr int k = prefixArity<D, sizeof...(A), A...>();
        if constexpr (k == int(sizeof...(A))) o_ = Ref<Obj>(new Impl<D>(D(static_cast<F&&>(f))));
        else {
            // fewer parameters (`(n) => …` where `(n, s) => void` is expected): the rest are dropped
            auto w = [g = D(static_cast<F&&>(f))](A... a) mutable { callFirst(g, std::make_index_sequence<size_t(k)>{}, a...); };
            o_ = Ref<Obj>(new Impl<decltype(w)>(static_cast<decltype(w)&&>(w)));
        }
    }
    // A function of another type where this one is expected, as JS allows: fewer parameters (the
    // extra arguments are dropped: `() => …` given for `(vehicle, slot) => void`) or a result
    // ignored by a void type. Every conversion of one function compares equal to the others (and
    // keeps a bound method's identity), so removeListener still finds what addListener got.
    template <class R2, class... B,
              class = std::enable_if_t<(sizeof...(B) <= sizeof...(A)) && !std::is_same<R2(B...), R(A...)>::value>>
    Function(const Function<R2(B...)>& g) {
        if (!g.o_.get()) return;
        Function<R2(B...)> h = g;
        *this = Function([h](A... a) -> R { return callPrefix(h, std::index_sequence_for<B...>{}, a...); });
        const bool bound = g.o_->key0 != nullptr;
        o_->key0 = bound ? g.o_->key0 : static_cast<const void*>(g.o_.get());
        o_->key1 = bound ? g.o_->key1 : 0;
    }
    // `obj.method` as a value: equal to every other binding of `method` (hash of its name) on `obj`
    template <class F> static Function bound(const void* obj, uint32_t method, F&& f) {
        Function r(static_cast<F&&>(f));
        r.o_->key0 = obj;
        r.o_->key1 = method;
        return r;
    }
    R operator()(A... a) const { return o_->call(static_cast<A&&>(a)...); }
    explicit operator bool() const { return o_.get() != nullptr; }
    bool operator==(std::nullptr_t) const { return o_.get() == nullptr; }
    bool operator!=(std::nullptr_t) const { return o_.get() != nullptr; }
    // JS identity: the function object, or what a bound method / converted function stands for (key0, key1)
    const void* identity0() const { return o_.get() && o_->key0 ? o_->key0 : static_cast<const void*>(o_.get()); }
    uint32_t identity1() const { return o_.get() && o_->key0 ? o_->key1 : 0; }
    bool operator==(const Function& o) const { return identity0() == o.identity0() && identity1() == o.identity1(); }
    bool operator!=(const Function& o) const { return !(*this == o); }

private:
    template <class G, size_t... I> static void callFirst(G& g, std::index_sequence<I...>, A&... a) {
        std::tuple<A&...> t(a...);
        g(std::get<I>(t)...);
    }
    template <class R2, class... B, size_t... I>
    static R callPrefix(const Function<R2(B...)>& g, std::index_sequence<I...>, A&... a) {
        std::tuple<A&...> t(a...);
        if constexpr (std::is_void<R>::value) g(std::get<I>(t)...);
        else return g(std::get<I>(t)...);
    }
    Ref<Obj> o_;
};

// ---------------------------------------------------------------- interfaces

// Base of every interface the compiler generates (abstract C++ classes the implementing classes derive
// from, virtually): the object behind the interface (reference counting, identity) and casts by
// type id (no RTTI: every generated class answers for its own id and its interfaces' ids).
class IObject {
public:
    virtual RefObject* dskObject_() = 0;
    virtual void* dskCast_(int32_t id) = 0;

protected:
    ~IObject() = default;
};

// A reference to an interface (`dsk::IRef<IDamageable>`): reference counted through the object,
// `->`, `if (r)`, `== nullptr` (a destroyed component behind it is null, like Ref).
template <class I>
class IRef {
public:
    IRef() = default;
    IRef(std::nullptr_t) {}
    IRef(I* p) : p_(p) { if (p_) p_->dskObject_()->retain(); }
    IRef(const IRef& o) : p_(o.p_) { if (p_) p_->dskObject_()->retain(); }
    IRef(IRef&& o) noexcept : p_(o.p_) { o.p_ = nullptr; }
    template <class U, class = std::enable_if_t<std::is_convertible<U*, I*>::value>>
    IRef(const Ref<U>& o) : IRef(static_cast<I*>(o.get())) {}
    template <class U, class = std::enable_if_t<std::is_convertible<U*, I*>::value && !std::is_same<U, I>::value>>
    IRef(const IRef<U>& o) : IRef(static_cast<I*>(o.get())) {}
    ~IRef() { drop(); }
    IRef& operator=(const IRef& o) {
        I* old = p_;
        p_ = o.p_;
        if (p_) p_->dskObject_()->retain();
        if (old) old->dskObject_()->release();
        return *this;
    }
    IRef& operator=(IRef&& o) noexcept {
        if (this != &o) {
            drop();
            p_ = o.p_;
            o.p_ = nullptr;
        }
        return *this;
    }
    IRef& operator=(std::nullptr_t) { drop(); return *this; }
    I* get() const { return p_; }
    I* operator->() const { return p_; }
    bool alive() const { return p_ && !p_->dskObject_()->refDead(); }
    explicit operator bool() const { return alive(); }
    bool operator==(std::nullptr_t) const { return !alive(); }
    bool operator!=(std::nullptr_t) const { return alive(); }
    // identity: the same object (whatever the interface)
    const void* identity_() const { return p_ ? (const void*)p_->dskObject_() : nullptr; }
    template <class U> bool operator==(const IRef<U>& o) const { return identity_() == o.identity_(); }
    template <class U> bool operator!=(const IRef<U>& o) const { return identity_() != o.identity_(); }
    template <class U> bool operator==(const Ref<U>& o) const { return identity_() == (const void*)static_cast<RefObject*>(o.get()); }
    template <class U> bool operator!=(const Ref<U>& o) const { return !(*this == o); }

private:
    I* p_ = nullptr;
    void drop() {
        I* old = p_;
        p_ = nullptr;
        if (old) old->dskObject_()->release();
    }
};

namespace rt {
// dynamic casts by generated type id: null when the object is not of that class / interface
template <class T, class S> Ref<T> castRef(const S& s, int32_t id) {
    auto* p = s.get();
    return Ref<T>(p ? static_cast<T*>(p->dskCast_(id)) : nullptr);
}
template <class T, class S> IRef<T> castIRef(const S& s, int32_t id) {
    auto* p = s.get();
    return IRef<T>(p ? static_cast<T*>(p->dskCast_(id)) : nullptr);
}
// object identity of references / interface references (=== between them)
template <class T> const void* identityOf(const Ref<T>& r) { return r.get() ? (const void*)static_cast<RefObject*>(r.get()) : nullptr; }
template <class T> const void* identityOf(const IRef<T>& r) { return r.identity_(); }
inline const void* identityOf(std::nullptr_t) { return nullptr; }
template <class S> bool isInstance(const S& s, int32_t id) {
    auto* p = s.get();
    return p && p->dskCast_(id) != nullptr;
}
// `finally` blocks: runs when the scope ends (return, exception or the end of the try)
template <class F> struct FinallyGuard {
    F f;
    ~FinallyGuard() { f(); }
};
template <class F> FinallyGuard<F> finallyGuard(F f) { return FinallyGuard<F>{f}; }
}  // namespace rt

// ---------------------------------------------------------------- Array

template <class T>
class Array {
    struct Data : RefObject {
        std::vector<T> v;
    };

public:
    Array() = default;  // null
    Array(std::nullptr_t) {}
    Array(std::initializer_list<T> l) : d_(new Data) { d_->v.assign(l.begin(), l.end()); }
    static Array create() { Array a; a.d_ = new Data; return a; }
    static Array withLength(int32_t n) { Array a = create(); a.d_->v.resize(n > 0 ? (size_t)n : 0); return a; }
    static Array fromVector(std::vector<T> v) { Array a = create(); a.d_->v = std::move(v); return a; }

    bool isNull() const { return !d_.get(); }
    explicit operator bool() const { return d_.get() != nullptr; }  // JS: every array is truthy
    bool operator==(std::nullptr_t) const { return isNull(); }
    bool operator!=(std::nullptr_t) const { return !isNull(); }
    bool operator==(const Array& o) const { return d_.get() == o.d_.get(); }
    bool operator!=(const Array& o) const { return d_.get() != o.d_.get(); }

    int32_t length() const { return (int32_t)d_->v.size(); }
    void setLength(int32_t n) { d_->v.resize(n > 0 ? (size_t)n : 0); }
    // reads out of range give T() (JS: undefined)
    // (bool: by value — std::vector<bool> hands out proxies, a reference would dangle)
    using GetT = std::conditional_t<std::is_same<T, bool>::value, bool, const T&>;
    GetT get(int32_t i) const {
        if ((uint32_t)i < d_->v.size()) return d_->v[(size_t)i];
        static const T none{};
        return none;
    }
    // writes past the end grow the array (JS)
    T& ref(int32_t i) {
        if ((uint32_t)i >= d_->v.size()) d_->v.resize((size_t)i + 1);
        return d_->v[(size_t)i];
    }
    GetT set(int32_t i, const T& x) {
        if ((uint32_t)i >= d_->v.size()) d_->v.resize((size_t)i + 1);
        d_->v[(size_t)i] = x;
        return d_->v[(size_t)i];
    }
    std::vector<T>& vec() const { return d_->v; }

    int32_t push(const T& x) { d_->v.push_back(x); return length(); }
    template <class... M> int32_t push(const T& x, const M&... more) { d_->v.push_back(x); return push(more...); }
    T pop() {
        if (d_->v.empty()) return T{};
        T x = std::move(d_->v.back());
        d_->v.pop_back();
        return x;
    }
    T shift() {
        if (d_->v.empty()) return T{};
        T x = std::move(d_->v.front());
        d_->v.erase(d_->v.begin());
        return x;
    }
    int32_t unshift(const T& x) { d_->v.insert(d_->v.begin(), x); return length(); }
    Array splice(int32_t start, int32_t count = INT_MAX) {
        int32_t n = length();
        start = clampIndex(start, n);
        if (count > n - start) count = n - start;
        if (count < 0) count = 0;
        Array out = create();
        out.d_->v.assign(d_->v.begin() + start, d_->v.begin() + start + count);
        d_->v.erase(d_->v.begin() + start, d_->v.begin() + start + count);
        return out;
    }
    template <class... M> Array splice(int32_t start, int32_t count, const T& first, const M&... more) {
        Array out = splice(start, count);
        int32_t at = clampIndex(start, length());
        std::vector<T> items{first, more...};
        d_->v.insert(d_->v.begin() + at, items.begin(), items.end());
        return out;
    }
    int32_t indexOf(const T& x, int32_t from = 0) const {
        for (int32_t i = from < 0 ? 0 : from; i < length(); i++) if (eq(d_->v[(size_t)i], x)) return i;
        return -1;
    }
    int32_t lastIndexOf(const T& x) const {
        for (int32_t i = length() - 1; i >= 0; i--) if (eq(d_->v[(size_t)i], x)) return i;
        return -1;
    }
    bool includes(const T& x) const { return indexOf(x) >= 0; }
    Array slice(int32_t a = 0, int32_t b = INT_MAX) const {
        int32_t n = length();
        a = clampIndex(a, n);
        b = b == INT_MAX ? n : clampIndex(b, n);
        Array out = create();
        if (b > a) out.d_->v.assign(d_->v.begin() + a, d_->v.begin() + b);
        return out;
    }
    Array concat(const Array& o) const {
        Array out = create();
        out.d_->v = d_->v;
        out.d_->v.insert(out.d_->v.end(), o.d_->v.begin(), o.d_->v.end());
        return out;
    }
    Array& reverse() { std::vector<T>& v = d_->v; for (size_t i = 0, j = v.size(); i + 1 < j; i++, j--) std::swap(v[i], v[j - 1]); return *this; }
    // comparator returning a number (JS): stable like Array.prototype.sort
    template <class F> Array& sort(F cmp) {
        stableSort([&](const T& a, const T& b) { return cmp(a, b) < 0; });
        return *this;
    }
    Array& sortDefault() { stableSort([](const T& a, const T& b) { return a < b; }); return *this; }
    // sort() without a comparator on non-strings (JS): compares the elements' string forms ([10, 9, 1] → [1, 10, 9])
    Array& sortAsStrings() {
        std::vector<T>& v = d_->v;
        size_t n = v.size();
        std::vector<String> keys(n);
        for (size_t i = 0; i < n; i++) { StrBuf b; rt::appendTo(b, v[i]); keys[i] = b.str(); }
        // bottom-up stable merge sort of the indices by key
        std::vector<size_t> a(n), t(n);
        for (size_t i = 0; i < n; i++) a[i] = i;
        for (size_t w = 1; w < n; w *= 2) {
            for (size_t lo = 0; lo < n; lo += 2 * w) {
                size_t mid = lo + w < n ? lo + w : n, hi = lo + 2 * w < n ? lo + 2 * w : n, i = lo, j = mid, k = lo;
                while (i < mid && j < hi) t[k++] = keys[a[j]] < keys[a[i]] ? a[j++] : a[i++];
                while (i < mid) t[k++] = a[i++];
                while (j < hi) t[k++] = a[j++];
            }
            a.swap(t);
        }
        std::vector<T> out;
        out.reserve(n);
        for (size_t i = 0; i < n; i++) out.push_back(std::move(v[a[i]]));
        v.swap(out);
        return *this;
    }
    Array& fill(const T& x) { for (auto& e : d_->v) e = x; return *this; }
    String join(const String& sep = String::lit(",", 1)) const {
        StrBuf b;
        for (size_t i = 0; i < d_->v.size(); i++) {
            if (i) rt::appendTo(b, sep);
            rt::appendTo(b, d_->v[i]);
        }
        return b.str();
    }
    template <class F> void forEach(F f) const {
        for (int32_t i = 0; i < length(); i++) call(f, d_->v[(size_t)i], i);
    }
    template <class F> auto map(F f) const {
        using R = std::decay_t<decltype(call(f, std::declval<const T&>(), 0))>;
        Array<R> out = Array<R>::create();
        out.vec().reserve(d_->v.size());
        for (int32_t i = 0; i < length(); i++) out.vec().push_back(call(f, d_->v[(size_t)i], i));
        return out;
    }
    template <class F> Array filter(F f) const {
        Array out = create();
        for (int32_t i = 0; i < length(); i++) if (call(f, d_->v[(size_t)i], i)) out.d_->v.push_back(d_->v[(size_t)i]);
        return out;
    }
    template <class F> T find(F f) const {
        for (int32_t i = 0; i < length(); i++) if (call(f, d_->v[(size_t)i], i)) return d_->v[(size_t)i];
        return T{};
    }
    template <class F> int32_t findIndex(F f) const {
        for (int32_t i = 0; i < length(); i++) if (call(f, d_->v[(size_t)i], i)) return i;
        return -1;
    }
    template <class F> bool some(F f) const {
        for (int32_t i = 0; i < length(); i++) if (call(f, d_->v[(size_t)i], i)) return true;
        return false;
    }
    template <class F> bool every(F f) const {
        for (int32_t i = 0; i < length(); i++) if (!call(f, d_->v[(size_t)i], i)) return false;
        return true;
    }
    template <class F, class A> A reduce(F f, A acc) const {
        for (int32_t i = 0; i < length(); i++) acc = callReduce(f, acc, d_->v[(size_t)i], i);
        return acc;
    }
    template <class F, class A> A reduceRight(F f, A acc) const {
        for (int32_t i = length() - 1; i >= 0; i--) acc = callReduce(f, acc, d_->v[(size_t)i], i);
        return acc;
    }
    // arr.at(i): negative indices count from the end; out of range gives T() (JS: undefined)
    T at(int32_t i) const { return get(i < 0 ? i + length() : i); }

private:
    Ref<Data> d_;
    static int32_t clampIndex(int32_t i, int32_t n) { if (i < 0) i += n; return i < 0 ? 0 : (i > n ? n : i); }
    template <class F> static auto call(F& f, const T& x, int32_t i) {
        if constexpr (std::is_invocable<F&, const T&, int32_t>::value) return f(x, i);
        else if constexpr (std::is_invocable<F&, const T&>::value) return f(x);
        else return f();  // callbacks without parameters (`arr.map(() => v)`)
    }
    template <class F, class A> static A callReduce(F& f, const A& acc, const T& x, int32_t i) {
        if constexpr (std::is_invocable<F&, const A&, const T&, int32_t>::value) return f(acc, x, i);
        else return f(acc, x);
    }
    static bool eq(const T& a, const T& b) {
        if constexpr (std::is_floating_point<T>::value) return a == b;  // NaN never found, like indexOf
        else return a == b;
    }
    template <class L> void stableSort(L less) {
        // insertion merge sort without exceptions / allocation surprises: std::stable_sort is fine here
        std::vector<T>& v = d_->v;
        std::vector<T> tmp(v.size());
        mergeSort(v, tmp, 0, v.size(), less);
    }
    template <class L> static void mergeSort(std::vector<T>& v, std::vector<T>& tmp, size_t lo, size_t hi, L& less) {
        if (hi - lo < 2) return;
        if (hi - lo <= 12) {
            for (size_t i = lo + 1; i < hi; i++)
                for (size_t j = i; j > lo && less(v[j], v[j - 1]); j--) std::swap(v[j], v[j - 1]);
            return;
        }
        size_t mid = lo + (hi - lo) / 2;
        mergeSort(v, tmp, lo, mid, less);
        mergeSort(v, tmp, mid, hi, less);
        size_t a = lo, b = mid, o = lo;
        while (a < mid && b < hi) tmp[o++] = less(v[b], v[a]) ? v[b++] : v[a++];
        while (a < mid) tmp[o++] = v[a++];
        while (b < hi) tmp[o++] = v[b++];
        for (size_t i = lo; i < hi; i++) v[i] = std::move(tmp[i]);
    }
};

namespace rt {
Array<String> split(const String& s, const String& sep, int32_t limit = -1);
String replaceLiteralFn(const String& s, const String& needle,
                        const std::function<String(const String&, int32_t, const String&)>& fn, bool all);
template <class T> void appendTo(StrBuf& b, const Array<T>& a) {
    if (a.isNull()) { b.append("null"); return; }
    for (int32_t i = 0; i < a.length(); i++) {
        if (i) b.append(",");
        appendTo(b, a.get(i));
    }
}
}  // namespace rt

// ---------------------------------------------------------------- Map / Set (insertion ordered)

namespace rt {
template <class K, class = void> struct KeyHash {
    size_t operator()(const K& k) const { return std::hash<K>()(k); }
};
template <> struct KeyHash<float> {
    size_t operator()(float f) const {
        if (f == 0) f = 0;  // +0 / -0 are the same key (SameValueZero)
        if (f != f) return 0x7fc00000u;
        uint32_t u; memcpy(&u, &f, 4); return u * 2654435761u;
    }
};
template <> struct KeyHash<String> { size_t operator()(const String& s) const { return s.hash(); } };
template <class T> struct KeyHash<Ref<T>> { size_t operator()(const Ref<T>& r) const { return std::hash<const void*>()((const void*)r.get()); } };
// functions as keys (Set<(x) => void> of listeners): by identity, like JS
template <class S> struct KeyHash<Function<S>> { size_t operator()(const Function<S>& f) const { return std::hash<const void*>()(f.identity0()) ^ (f.identity1() * 2654435761u); } };
template <class K> struct KeyEq {
    bool operator()(const K& a, const K& b) const { return a == b; }
};
template <> struct KeyEq<float> {
    bool operator()(float a, float b) const { return a == b || (a != a && b != b); }
};
template <class T> struct KeyEq<Ref<T>> {
    bool operator()(const Ref<T>& a, const Ref<T>& b) const { return a.get() == b.get(); }
};
}  // namespace rt

template <class K, class V>
class Map {
    struct Data : RefObject {
        std::vector<K> keys;
        std::vector<V> vals;
        std::vector<uint8_t> live;
        std::unordered_map<K, int32_t, rt::KeyHash<K>, rt::KeyEq<K>> index;
        int32_t count = 0, holes = 0;
    };

public:
    Map() = default;
    Map(std::nullptr_t) {}
    static Map create() { Map m; m.d_ = new Data; return m; }
    bool isNull() const { return !d_.get(); }
    explicit operator bool() const { return d_.get() != nullptr; }
    bool operator==(std::nullptr_t) const { return isNull(); }
    bool operator!=(std::nullptr_t) const { return !isNull(); }
    bool operator==(const Map& o) const { return d_.get() == o.d_.get(); }

    int32_t size() const { return d_->count; }
    bool has(const K& k) const { return d_->index.find(k) != d_->index.end(); }
    V get(const K& k) const {
        auto it = d_->index.find(k);
        return it == d_->index.end() ? V{} : d_->vals[(size_t)it->second];
    }
    V getOr(const K& k, const V& def) const {
        auto it = d_->index.find(k);
        return it == d_->index.end() ? def : d_->vals[(size_t)it->second];
    }
    Map& set(const K& k, const V& v) {
        auto it = d_->index.find(k);
        if (it != d_->index.end()) d_->vals[(size_t)it->second] = v;
        else {
            if (d_->holes > 32 && d_->holes * 2 > (int32_t)d_->keys.size()) compact();
            d_->index.emplace(k, (int32_t)d_->keys.size());
            d_->keys.push_back(k);
            d_->vals.push_back(v);
            d_->live.push_back(1);
            d_->count++;
        }
        return *this;
    }
    bool remove(const K& k) {  // JS `delete`
        auto it = d_->index.find(k);
        if (it == d_->index.end()) return false;
        size_t i = (size_t)it->second;
        d_->index.erase(it);
        d_->live[i] = 0;
        d_->vals[i] = V{};
        d_->count--;
        d_->holes++;  // compacted by a later set() (removing while iterating stays safe)
        return true;
    }
    void clear() { d_->keys.clear(); d_->vals.clear(); d_->live.clear(); d_->index.clear(); d_->count = 0; d_->holes = 0; }
    // iteration by slot (entries added meanwhile are visited, removed ones skipped — like JS)
    int32_t slotCount() const { return (int32_t)d_->keys.size(); }
    bool slotLive(int32_t i) const { return i < (int32_t)d_->live.size() && d_->live[(size_t)i]; }
    const K& keyAt(int32_t i) const { return d_->keys[(size_t)i]; }
    const V& valueAt(int32_t i) const { return d_->vals[(size_t)i]; }
    template <class F> void forEach(F f) const {
        for (int32_t i = 0; i < slotCount(); i++)
            if (slotLive(i)) {
                if constexpr (std::is_invocable<F&, const V&, const K&>::value) f(d_->vals[(size_t)i], d_->keys[(size_t)i]);
                else f(d_->vals[(size_t)i]);
            }
    }
    Array<K> keys() const { Array<K> a = Array<K>::create(); for (int32_t i = 0; i < slotCount(); i++) if (slotLive(i)) a.push(keyAt(i)); return a; }
    Array<V> values() const { Array<V> a = Array<V>::create(); for (int32_t i = 0; i < slotCount(); i++) if (slotLive(i)) a.push(valueAt(i)); return a; }

private:
    Ref<Data> d_;
    void compact() {
        Data& d = *d_;
        size_t w = 0;
        for (size_t r = 0; r < d.keys.size(); r++) {
            if (!d.live[r]) continue;
            if (w != r) { d.keys[w] = std::move(d.keys[r]); d.vals[w] = std::move(d.vals[r]); d.live[w] = 1; d.index[d.keys[w]] = (int32_t)w; }
            w++;
        }
        d.keys.resize(w); d.vals.resize(w); d.live.resize(w); d.holes = 0;
    }
};

template <class T>
class Set {
public:
    Set() = default;
    Set(std::nullptr_t) {}
    static Set create() { Set s; s.m_ = Map<T, bool>::create(); return s; }
    bool isNull() const { return m_.isNull(); }
    explicit operator bool() const { return !m_.isNull(); }
    bool operator==(std::nullptr_t) const { return isNull(); }
    bool operator!=(std::nullptr_t) const { return !isNull(); }
    bool operator==(const Set& o) const { return m_ == o.m_; }
    int32_t size() const { return m_.size(); }
    bool has(const T& x) const { return m_.has(x); }
    Set& add(const T& x) { if (!m_.has(x)) m_.set(x, true); return *this; }
    bool remove(const T& x) { return m_.remove(x); }
    void clear() { m_.clear(); }
    int32_t slotCount() const { return m_.slotCount(); }
    bool slotLive(int32_t i) const { return m_.slotLive(i); }
    const T& keyAt(int32_t i) const { return m_.keyAt(i); }
    template <class F> void forEach(F f) const { for (int32_t i = 0; i < slotCount(); i++) if (slotLive(i)) f(keyAt(i)); }
    Array<T> values() const { return m_.keys(); }

private:
    Map<T, bool> m_;
};

// ---------------------------------------------------------------- more built-ins (dsk/jslib.h, dsk/jsdate.h)

namespace rt {
inline String fromCharCodes(std::initializer_list<float> codes) {
    std::u16string u;
    for (float c : codes) u.push_back((char16_t)(jslib::toUint32(c) & 0xFFFF));
    return String::fromUtf16(u.data(), u.size());
}
inline String fromCharCodes(const Array<float>& codes) {
    std::u16string u;
    for (int32_t i = 0; i < codes.length(); i++) u.push_back((char16_t)(jslib::toUint32(codes.get(i)) & 0xFFFF));
    return String::fromUtf16(u.data(), u.size());
}
inline String fromCodePoints(std::initializer_list<float> cps) {
    StrBuf b;
    char t[4];
    for (float c : cps) b.append(t, jslib::encodeUtf8(jslib::toUint32(c), t));
    return b.str();
}
inline String fromCodePoints(const Array<float>& cps) {
    StrBuf b;
    char t[4];
    for (int32_t i = 0; i < cps.length(); i++) b.append(t, jslib::encodeUtf8(jslib::toUint32(cps.get(i)), t));
    return b.str();
}
inline float localeCompare(const String& a, const String& b) { return (float)jslib::localeCompare(a.c_str(), a.length(), b.c_str(), b.length()); }
inline String toPrecision(float v, int32_t p) { char t[128]; return String(t, jslib::toPrecision(v, p, t)); }
inline String toExponential(float v, int32_t digits) { char t[128]; return String(t, jslib::toExponential(v, digits, t)); }
// arr.flat() (one level) / arr.flatMap(f) = flat(map(f))
template <class U> Array<U> flat(const Array<Array<U>>& a) {
    Array<U> out = Array<U>::create();
    for (int32_t i = 0; i < a.length(); i++) {
        const Array<U>& x = a.get(i);
        if (!x.isNull()) out.vec().insert(out.vec().end(), x.vec().begin(), x.vec().end());
    }
    return out;
}
// arr.keys(): the indices
template <class A> Array<float> indices(const A& a) {
    Array<float> out = Array<float>::create();
    for (int32_t i = 0; i < a.length(); i++) out.push((float)i);
    return out;
}
// Object.is on numbers (SameValue: NaN is NaN, +0 is not -0)
inline bool sameValue(float a, float b) {
    uint32_t x, y;
    __builtin_memcpy(&x, &a, 4);
    __builtin_memcpy(&y, &b, 4);
    if (isNaNBits(a)) return isNaNBits(b);
    return x == y;
}
}  // namespace rt

// Date: one time value (double ms since 1970 UTC; NaN = Invalid Date) shared by reference like a JS object
class Date {
    struct Data : RefObject {
        double t = 0;
    };
    Ref<Data> d_;

public:
    Date() = default;
    Date(std::nullptr_t) {}
    static Date fromTime(double t) { Date d; d.d_ = new Data; d.d_->t = jsdate::clip(t); return d; }
    static Date now() { return fromTime(jsdate::nowMs()); }
    static Date fromParts(float y, float mo, float d = 1, float h = 0, float mi = 0, float s = 0, float ms = 0) { return fromTime(jsdate::fromLocalParts(y, mo, d, h, mi, s, ms)); }
    static Date parse(const String& s) { return fromTime(jsdate::parse(s.c_str(), s.length())); }
    static Date copyOf(const Date& o) { return fromTime(o.d_->t); }
    bool isNull() const { return !d_.get(); }
    explicit operator bool() const { return d_.get() != nullptr; }
    bool operator==(std::nullptr_t) const { return isNull(); }
    bool operator!=(std::nullptr_t) const { return !isNull(); }
    bool operator==(const Date& o) const { return d_.get() == o.d_.get(); }
    bool operator!=(const Date& o) const { return d_.get() != o.d_.get(); }
    double time() const { return d_->t; }
    float get(int32_t field, bool utc) const { return (float)jsdate::get(d_->t, field, utc); }
    void set(int32_t first, bool utc, std::initializer_list<float> v) {
        double a[4];
        int32_t n = 0;
        for (float x : v) if (n < 4) a[n++] = x;
        d_->t = jsdate::set(d_->t, first, n, a, utc);
    }
    float timezoneOffset() const { return jsdate::isNaN(d_->t) ? (float)jsdate::nan() : (float)(-jsdate::zoneOffsetMs(d_->t) / 60000.0); }
    String format(int32_t kind) const { char b[96]; int32_t n = jsdate::format(d_->t, kind, b); return String(b, n); }
};
namespace rt {
inline void appendTo(StrBuf& b, const Date& d) {
    if (d.isNull()) { b.append("null"); return; }
    char t[96];
    b.append(t, jsdate::format(d.time(), jsdate::ToString, t));  // `${date}` / String(date): toString()
}
}  // namespace rt

// ---------------------------------------------------------------- numbers (JS semantics on floats)

namespace rt {
// ToInt32 (`x | 0`, bit operators): truncation modulo 2^32, NaN / Infinity -> 0
inline int32_t toInt32(float v) {
    if (v > -2147483648.0f && v < 2147483648.0f) return (int32_t)v;
    if (!(v == v) || std::isinf(v)) return 0;
    double m = std::fmod(std::trunc((double)v), 4294967296.0);
    if (m < 0) m += 4294967296.0;
    return (int32_t)(uint32_t)m;
}
inline int32_t toInt32(double v) { return toInt32((float)v); }
inline int32_t toInt32(int32_t v) { return v; }
// JS `%` on numbers
inline float mod(float a, float b) { return std::fmod(a, b); }
// integer `%`: JS gives NaN for x % 0; C++ would trap — 0 here
inline int32_t imod(int32_t a, int32_t b) { return b == 0 ? 0 : (b == -1 ? 0 : a % b); }
inline float jsRound(float v) { return std::floor(v + 0.5f); }
inline float jsSign(float v) { return v > 0 ? 1.0f : (v < 0 ? -1.0f : v); }
inline float jsMax(float a, float b) { return (a != a || b != b) ? NAN : (a > b ? a : b); }
inline float jsMin(float a, float b) { return (a != a || b != b) ? NAN : (a < b ? a : b); }
template <class... A> float jsMax(float a, float b, A... more) { return jsMax(jsMax(a, b), (float)more...); }
template <class... A> float jsMin(float a, float b, A... more) { return jsMin(jsMin(a, b), (float)more...); }
// Math.max(...list) / Math.min(...list): -Infinity / Infinity for an empty list (JS)
template <class L> float jsMaxOf(const L& l) { float m = -__builtin_huge_valf(); for (int32_t i = 0; i < l.length(); i++) m = jsMax(m, (float)l.get(i)); return m; }
template <class L> float jsMinOf(const L& l) { float m = __builtin_huge_valf(); for (int32_t i = 0; i < l.length(); i++) m = jsMin(m, (float)l.get(i)); return m; }
float parseFloat(const String& s);
float parseInt(const String& s, int32_t radix = 10);
float toNumber(const String& s);  // Number(s)
inline bool truthy(float v) { return v != 0 && v == v; }

// an argument for a by-reference parameter (a math value the callee modifies in place, the compiler ParamInfo.byRef):
// an lvalue is passed as itself (the caller's variable / field changes, like TypeScript's shared object), a
// temporary lives until the end of the call's full expression; a `const T&` parameter of the caller passed on
// reaches the object it was bound to (TypeScript passes that same object along)
template <class T> inline std::remove_const_t<std::remove_reference_t<T>>& tmpRef(T&& v) {
    return const_cast<std::remove_const_t<std::remove_reference_t<T>>&>(v);
}

// Number.isNaN / isFinite by the bits (the 3DS build uses -ffast-math: std::isnan / isfinite fold to constants)
inline bool isNaNBits(float v) { uint32_t b; __builtin_memcpy(&b, &v, 4); return (b & 0x7f800000u) == 0x7f800000u && (b & 0x7fffffu) != 0; }
inline bool isFiniteBits(float v) { uint32_t b; __builtin_memcpy(&b, &v, 4); return (b & 0x7f800000u) != 0x7f800000u; }

// `number | null`, `FVector | null`... (the compiler 'opt'): a value that may be absent. Compared with nullptr like the
// references; TypeScript narrows before using the value (`.value()`), `??` = valueOr
}  // namespace rt
template <class T> class Opt {
    T v_{};
    bool has_ = false;

public:
    Opt() = default;
    Opt(std::nullptr_t) {}
    Opt(const T& v) : v_(v), has_(true) {}
    bool hasValue() const { return has_; }
    const T& value() const { return v_; }
    T& value() { return v_; }
    T valueOr(const T& d) const { return has_ ? v_ : d; }
    bool operator==(std::nullptr_t) const { return !has_; }
    bool operator!=(std::nullptr_t) const { return has_; }
    bool operator==(const Opt& o) const { return has_ == o.has_ && (!has_ || v_ == o.v_); }
    bool operator!=(const Opt& o) const { return !(*this == o); }
};
namespace rt {
inline bool truthyValue(float v) { return truthy(v); }
inline bool truthyValue(int32_t v) { return v != 0; }
template <class T> inline bool truthyValue(const T&) { return true; }
template <class T> inline bool truthy(const Opt<T>& v) { return v.hasValue() && truthyValue(v.value()); }
template <class To, class From> inline Opt<To> optCast(const Opt<From>& v) { return v.hasValue() ? Opt<To>((To)v.value()) : Opt<To>(); }
template <class K, class V> inline Opt<V> getOpt(const Map<K, V>& m, const K& k) { return !m.isNull() && m.has(k) ? Opt<V>(m.get(k)) : Opt<V>(); }

}  // namespace rt

}  // namespace dsk
